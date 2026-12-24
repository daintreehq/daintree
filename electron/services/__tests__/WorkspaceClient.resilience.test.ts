/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrokerError } from "../rpc/RequestResponseBroker.js";
import {
  _resetScheduledRunAdmissionForTest,
  reserveScheduledLaunch,
} from "../scheduledRuns/scheduledRunAdmission.js";

const { mockHosts, MockWorkspaceHostProcess } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require("events") as typeof import("events");

  const mockHosts: any[] = [];

  class MockWorkspaceHostProcess extends EventEmitter {
    projectPath: string;
    private _isReady = false;
    private _isDisposed = false;
    private readyResolve: (() => void) | null = null;
    private readyPromise: Promise<void>;
    private responseHandlers = new Map<string, (result: any) => void>();
    private responseRejects = new Map<string, (error: Error) => void>();

    constructor(projectPath: string) {
      super();
      this.projectPath = projectPath;
      this.readyPromise = new Promise((resolve) => {
        this.readyResolve = resolve;
      });
      mockHosts.push(this);
    }

    waitForReady(): Promise<void> {
      return this.readyPromise;
    }

    isReady(): boolean {
      return this._isReady && !this._isDisposed;
    }

    generateRequestId(): string {
      return `req-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    }

    send = vi.fn((_msg?: unknown) => true);

    // Mirrors the real host: the policy is cached for replay on every host and
    // only delivered to the ones the client chose.
    cachedWorkspacePolicy: unknown = null;
    setWorkspacePowerPolicy = vi.fn((policy: unknown, deliver: boolean) => {
      this.cachedWorkspacePolicy = policy;
      if (deliver) this.send({ type: "set-workspace-power-policy", policy });
    });

    flushWorkspacePowerPolicy = vi.fn(() => {
      if (this.cachedWorkspacePolicy === null) return;
      this.send({ type: "set-workspace-power-policy", policy: this.cachedWorkspacePolicy });
    });

    // `timeoutMs` mirrors the real WorkspaceHostProcess signature so callers
    // that scope a request's budget can be asserted on.
    sendWithResponse = vi.fn(
      <T>(request: { requestId: string; type: string }, _timeoutMs?: number): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
          this.responseHandlers.set(request.requestId, resolve);
          this.responseRejects.set(request.requestId, reject);
        });
      }
    );

    pauseHealthCheck = vi.fn();
    resumeHealthCheck = vi.fn();
    dispose = vi.fn(() => {
      this._isDisposed = true;
    });

    manualRestart = vi.fn(() => {
      // Emulate the real host: a manual restart emits "restarted" so
      // `WorkspaceClient` runs reloadProjectAfterRestart.
      this.emit("restarted");
    });

    setLogLevelOverrides = vi.fn();
    relayFetchThrottle = vi.fn();

    // Test helpers
    simulateReady(): void {
      this._isReady = true;
      if (this.readyResolve) {
        this.readyResolve();
        this.readyResolve = null;
      }
    }

    resolveRequest(requestId: string, result: any = {}): void {
      const handler = this.responseHandlers.get(requestId);
      if (handler) {
        this.responseHandlers.delete(requestId);
        handler(result);
      }
    }

    rejectRequest(requestId: string, error: Error): void {
      const handler = this.responseRejects.get(requestId);
      if (handler) {
        this.responseRejects.delete(requestId);
        this.responseHandlers.delete(requestId);
        handler(error);
      }
    }

    getLastRequest(): { requestId: string; type: string; [key: string]: any } | undefined {
      const calls = this.sendWithResponse.mock.calls;
      if (calls.length === 0) return undefined;
      return calls[calls.length - 1][0] as any;
    }

    getAllRequests(): Array<{ requestId: string; type: string; [key: string]: any }> {
      return this.sendWithResponse.mock.calls.map(([req]: any) => req);
    }
  }

  return { mockHosts, MockWorkspaceHostProcess };
});

vi.mock("../WorkspaceHostProcess.js", () => ({
  WorkspaceHostProcess: MockWorkspaceHostProcess,
}));

vi.mock("electron", () => {
  return {
    BrowserWindow: {
      getAllWindows: vi.fn(() => []),
    },
  };
});

vi.mock("../events.js", () => ({
  events: {
    emit: vi.fn(),
  },
}));

// Project ids that currently have a live (active or cached) view in some
// window — the residency signal that keeps a dormant host past its grace.
const { liveViewProjectIds, liveViewsFor, getWebContentsForProject } = vi.hoisted(() => {
  const liveViewProjectIds = new Set<string>();
  const liveViewsFor = (projectId: string) =>
    liveViewProjectIds.has(projectId) ? [{ id: 1 }] : [];
  const getWebContentsForProject = vi.fn(liveViewsFor);
  return { liveViewProjectIds, liveViewsFor, getWebContentsForProject };
});

vi.mock("../../window/webContentsRegistry.js", () => ({ getWebContentsForProject }));

// `WorkspaceHostPool` reads forge settings via `projectStore` to plumb into
// the `load-project` payload (#8316). Stub it so importing the pool doesn't
// fire ProjectStore's eager `app.getPath("userData")` constructor.
vi.mock("../ProjectStore.js", () => ({
  projectStore: {
    getProjectSettings: vi.fn().mockResolvedValue({ runCommands: [] }),
    resolveProjectIdForPath: vi.fn((p: string) => `id-for-${p}`),
  },
}));

import path from "path";
import { resolve as pathResolve } from "path";
import { WorkspaceClient } from "../WorkspaceClient.js";
import { projectStore } from "../ProjectStore.js";
import { CHANNELS } from "../../ipc/channels.js";
import { setWindowRegistry } from "../../window/windowRef.js";
import type { WindowRegistry } from "../../window/WindowRegistry.js";

type MockHost = InstanceType<typeof MockWorkspaceHostProcess>;

// After simulateReady(), sendWithResponse is called asynchronously (next microtask).
// This helper waits for that to happen.
const tick = () => new Promise((r) => setTimeout(r, 0));

let nextWcId = 100;
/** Create a mock webContents with the properties needed by attachDirectPort. */
function createMockWebContents() {
  return {
    id: nextWcId++,
    isDestroyed: vi.fn(() => false),
    isCrashed: vi.fn(() => false),
    getURL: vi.fn(() => "app://daintree/index.html"),
    send: vi.fn(),
    postMessage: vi.fn(),
  };
}

describe("WorkspaceClient multi-process manager", () => {
  let client: WorkspaceClient;

  beforeEach(() => {
    mockHosts.length = 0;

    client = new WorkspaceClient({
      maxRestartAttempts: 3,
      showCrashDialog: false,
      healthCheckIntervalMs: 1000,
      // Pin the dormant warm-pool cap so eviction assertions stay deterministic
      // regardless of the host machine's RAM (the default is now RAM-scaled).
      maxWarmEntries: 3,
    });
  });

  afterEach(() => {
    client.dispose();
  });

  function h(index: number): MockHost {
    return mockHosts[index];
  }

  /** Helper: simulateReady + wait for initPromise's sendWithResponse + resolve it */
  async function readyAndResolveLoad(hostIndex: number): Promise<void> {
    h(hostIndex).simulateReady();
    await tick();
    const req = h(hostIndex).getLastRequest()!;
    h(hostIndex).resolveRequest(req.requestId);
    await tick();
  }

  describe("fetchWorktree (#12091)", () => {
    /** Load a project and settle its init round-trip so the pool can route. */
    async function loadedProject(rootPath: string): Promise<MockHost> {
      const load = client.loadProject(rootPath, 1);
      await readyAndResolveLoad(0);
      await load;
      return h(0);
    }

    it("routes to the owning host and sends the normalized worktree id", async () => {
      // Monitor ids are `path.resolve`d, so an un-normalized spelling would
      // route correctly and then miss `monitors.get()` on the far side.
      const host = await loadedProject("/project-a");
      host.sendWithResponse.mockClear();

      const pending = client.fetchWorktree("/project-a/./wt-1/", false);
      await tick();

      const request = host.sendWithResponse.mock.calls.at(-1)![0] as {
        requestId: string;
        type: string;
        worktreeId: string;
        prune: boolean;
      };
      expect(request.type).toBe("fetch-worktree");
      expect(request.worktreeId).toBe(pathResolve("/project-a/wt-1"));
      expect(request.prune).toBe(false);

      host.resolveRequest(request.requestId, { result: { status: "success", remote: "origin" } });
      await expect(pending).resolves.toEqual({ status: "success", remote: "origin" });
    });

    it("budgets far above the broker default — a fetch can queue behind another repo-wide batch", async () => {
      const host = await loadedProject("/project-a");
      host.sendWithResponse.mockClear();

      void client.fetchWorktree("/project-a/wt-1", true).catch(() => {});
      await tick();

      const timeoutMs = host.sendWithResponse.mock.calls.at(-1)![1] as number;
      expect(timeoutMs).toBeGreaterThan(30_000);
    });

    it("rejects rather than hanging when no host owns the path", async () => {
      await expect(client.fetchWorktree("/nowhere/wt", false)).rejects.toThrow(/No workspace host/);
    });

    it("rejects when the host answered but no fetch ran", async () => {
      // A result-less answer means the monitor was gone; resolving would report
      // a refresh that never happened.
      const host = await loadedProject("/project-a");
      host.sendWithResponse.mockClear();

      const pending = client.fetchWorktree("/project-a/wt-1", false);
      await tick();
      const request = host.sendWithResponse.mock.calls.at(-1)![0] as { requestId: string };
      host.resolveRequest(request.requestId, {});

      await expect(pending).rejects.toThrow(/did not run/);
    });
  });

  describe("createWorktree start commit (#15733)", () => {
    async function loadedProject(rootPath: string): Promise<MockHost> {
      const load = client.loadProject(rootPath, 1);
      await readyAndResolveLoad(0);
      await load;
      return h(0);
    }

    async function createWith(answer: Record<string, unknown>) {
      const host = await loadedProject("/project-a");
      host.sendWithResponse.mockClear();
      const pending = client.createWorktree("/project-a", {
        baseBranch: "origin/main",
        newBranch: "topic",
        path: "/project-a-topic",
        fromRemote: true,
        fetchBase: true,
      });
      await tick();
      const request = host.getLastRequest()!;
      host.resolveRequest(request.requestId, answer);
      return { request, result: await pending };
    }

    it("forwards fetchBase and passes the host's start commit on", async () => {
      const startCommit = "a".repeat(40);
      const { request, result } = await createWith({
        worktreeId: "/project-a-topic",
        branch: "topic",
        setupState: "pending",
        startCommit,
      });

      expect(request).toMatchObject({ type: "create-worktree", options: { fetchBase: true } });
      expect(result).toEqual({
        worktreeId: "/project-a-topic",
        branch: "topic",
        setupState: "pending",
        startCommit,
      });
    });

    it("waits far past the default budget, since a large checkout takes minutes (#18571)", async () => {
      const host = await loadedProject("/project-a");
      host.sendWithResponse.mockClear();
      const pending = client.createWorktree("/project-a", {
        baseBranch: "main",
        newBranch: "topic",
        path: "/project-a-topic",
      });
      await tick();
      const [request, timeoutMs] = host.sendWithResponse.mock.calls.at(-1)! as [
        { requestId: string },
        number,
      ];
      expect(timeoutMs).toBeGreaterThanOrEqual(10 * 60_000);
      host.resolveRequest(request.requestId, {
        worktreeId: "/project-a-topic",
      });
      await pending;
    });

    it("invents no start commit when the host reported none", async () => {
      const { result } = await createWith({
        worktreeId: "/project-a-topic",
        branch: "topic",
        setupState: "pending",
      });

      expect(result).not.toHaveProperty("startCommit");
    });
  });

  describe("loadProject", () => {
    it("creates a new host process for a new project", async () => {
      const loadPromise = client.loadProject("/project-a", 1);

      expect(mockHosts).toHaveLength(1);
      expect(h(0).projectPath).toBe(path.resolve("/project-a"));

      h(0).simulateReady();
      await tick();
      const req = h(0).getLastRequest()!;
      expect(req.type).toBe("load-project");
      expect(req.rootPath).toBe(path.resolve("/project-a"));
      h(0).resolveRequest(req.requestId);

      await loadPromise;
    });

    it("reuses existing host for same project from different window", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-a", 2);
      expect(mockHosts).toHaveLength(1);
      await load2;
    });

    it("creates separate hosts for different projects", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      expect(mockHosts).toHaveLength(2);
      expect(h(1).projectPath).toBe(path.resolve("/project-b"));

      await readyAndResolveLoad(1);
      await load2;
    });

    it("demotes the old host to background when the last window switches away (#10743)", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await load2;

      // refCount on project-a dropped to 0 — its host should be paused so it
      // stops full-rate polling while dormant.
      expect(h(0).send).toHaveBeenCalledWith({ type: "background" });
    });

    it("does NOT background the old host while another window still holds it (#10743)", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      // A second window also holds project-a (refCount = 2).
      const load1b = client.loadProject("/project-a", 2);
      await load1b;

      // Window 1 switches to project-b; project-a still has window 2.
      const load2 = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await load2;

      expect(h(0).send).not.toHaveBeenCalledWith({ type: "background" });
    });

    it("foregrounds a warm host when a window re-attaches after switch-away (#10743)", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      // Switch away: project-a is demoted to background (refCount 0).
      const load2 = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await load2;
      expect(h(0).send).toHaveBeenCalledWith({ type: "background" });

      // Re-attach to the still-warm project-a — the pool must resume it so it
      // doesn't stay paused (covers menu open / reopen / switch-back paths).
      const load3 = client.loadProject("/project-a", 1);
      await load3;
      expect(h(0).send).toHaveBeenCalledWith({ type: "foreground" });
    });

    it("seeds a newly created host with the workspace power policy in force", async () => {
      const withdrawn = { statusAllowed: false, backgroundWorkAllowed: false, attenuated: true };
      client.setWorkspacePowerPolicy(withdrawn);

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      // Without this the host boots fully permissioned while the attenuated
      // monitor config reaches it — watching and fetching behind a lock screen.
      expect(h(0).setWorkspacePowerPolicy).toHaveBeenCalledWith(withdrawn, true);
    });

    it("seeds a prewarmed host with the workspace power policy in force", async () => {
      const withdrawn = { statusAllowed: false, backgroundWorkAllowed: false, attenuated: true };
      client.setWorkspacePowerPolicy(withdrawn);

      client.prewarmProject("/project-a");

      expect(h(0).setWorkspacePowerPolicy).toHaveBeenCalledWith(withdrawn, true);
    });

    it("re-delivers the cached policy when a dormant host is re-attached", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await load2;

      // Withdrawal reaches every host, including the now-dormant project-a.
      const withdrawn = { statusAllowed: false, backgroundWorkAllowed: false, attenuated: true };
      client.setWorkspacePowerPolicy(withdrawn);
      expect(h(0).send).toHaveBeenCalledWith({
        type: "set-workspace-power-policy",
        policy: withdrawn,
      });

      // The matching grant reaches only the attached host — project-a keeps
      // caching the withdrawal without being woken.
      const granted = { statusAllowed: true, backgroundWorkAllowed: true, attenuated: false };
      client.setWorkspacePowerPolicy(granted);
      expect(h(0).send).not.toHaveBeenCalledWith({
        type: "set-workspace-power-policy",
        policy: granted,
      });

      // Re-attaching foregrounds it, and the host reconciles against the
      // policy it holds — so the grant has to land with the foreground.
      const load3 = client.loadProject("/project-a", 1);
      await load3;
      expect(h(0).send).toHaveBeenCalledWith({
        type: "set-workspace-power-policy",
        policy: granted,
      });
    });
  });

  describe("getAllStatesAsync", () => {
    it("routes to window-specific host when windowId provided", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const statesPromise = client.getAllStatesAsync(1);
      await tick();
      const req = h(0).getLastRequest()!;
      expect(req.type).toBe("get-all-states");
      h(0).resolveRequest(req.requestId, {
        states: [{ id: "wt-1", name: "Main" }],
      });

      const result = await statesPromise;
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("wt-1");
    });

    it("returns empty array when window has no project", async () => {
      const result = await client.getAllStatesAsync(999);
      expect(result).toEqual([]);
    });

    it("aggregates from all hosts in parallel when no windowId", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      const statesPromise = client.getAllStatesAsync();
      await tick();

      // Both hosts receive requests concurrently (parallel fan-out)
      const reqA = h(0).getLastRequest()!;
      const reqB = h(1).getLastRequest()!;
      expect(reqA.type).toBe("get-all-states");
      expect(reqB.type).toBe("get-all-states");

      h(0).resolveRequest(reqA.requestId, {
        states: [{ id: "wt-a", name: "A" }],
      });
      h(1).resolveRequest(reqB.requestId, {
        states: [{ id: "wt-b", name: "B" }],
      });

      const result = await statesPromise;
      expect(result).toHaveLength(2);
      expect(result.map((s) => s.id)).toEqual(["wt-a", "wt-b"]);
    });

    it("dedupes snapshots by id when no-window fallback sees the same worktree twice", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      const statesPromise = client.getAllStatesAsync();
      await tick();

      const reqA = h(0).getLastRequest()!;
      const reqB = h(1).getLastRequest()!;
      h(0).resolveRequest(reqA.requestId, {
        states: [
          { id: "wt-shared", name: "Shared", branch: "race-wt" },
          { id: "wt-a", name: "A" },
        ],
      });
      h(1).resolveRequest(reqB.requestId, {
        states: [
          { id: "wt-shared", name: "Shared duplicate", branch: "race-wt" },
          { id: "wt-b", name: "B" },
        ],
      });

      const result = await statesPromise;
      expect(result.map((s) => s.id)).toEqual(["wt-shared", "wt-a", "wt-b"]);
      expect(result.filter((s) => s.id === "wt-shared")).toHaveLength(1);
    });

    it("waits for the host to finish re-populating after a restart before reading, so a mid-syncMonitors partial list is never returned (#11387)", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      // Simulate a crash-restart: the pool reassigns currentReadyPromise to the
      // reload promise, which resolves only after load-project — and thus the
      // whole syncMonitors populate — completes. Until then this.monitors is
      // partial (often just the main worktree, which git enumerates first).
      h(0).emit("restarted");
      await tick();
      const reloadReq = h(0).getLastRequest()!;
      expect(reloadReq.type).toBe("load-project");

      // A read landing during the resync must NOT fire get-all-states yet — it
      // would observe the partial monitor map that restore wrongly trusts.
      const statesPromise = client.getAllStatesAsync(1);
      await tick();
      expect(
        h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "get-all-states")
      ).toHaveLength(0);

      // Once the reload settles, the gated read proceeds against the complete map.
      h(0).resolveRequest(reloadReq.requestId);
      await tick();
      const statesReq = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(statesReq).toBeDefined();
      h(0).resolveRequest(statesReq.requestId, {
        states: [{ id: "wt-1" }, { id: "wt-2" }],
      });

      expect((await statesPromise).map((s) => s.id)).toEqual(["wt-1", "wt-2"]);
    });

    it("returns [] without ever reading a partial map when the restart reload rejects (#11387)", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      h(0).emit("restarted");
      await tick();
      const reloadReq = h(0).getLastRequest()!;
      expect(reloadReq.type).toBe("load-project");

      const statesPromise = client.getAllStatesAsync(1);
      await tick();
      expect(
        h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "get-all-states")
      ).toHaveLength(0);

      // A failed/timed-out reload leaves the host's monitor map genuinely
      // partial (the host keeps syncing after the parent request rejects), so
      // the gate reports "unknown": it resolves [] WITHOUT ever sending
      // get-all-states — never reading, let alone trusting, a partial list —
      // and never hangs.
      h(0).rejectRequest(reloadReq.requestId, new Error("reload failed"));
      expect(await statesPromise).toEqual([]);
      expect(
        h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "get-all-states")
      ).toHaveLength(0);
    });
  });

  describe("project host state for remote views (#18293)", () => {
    const A = path.resolve("/project-a");

    function recordStates() {
      const states: Array<{ projectPath: string; state: string }> = [];
      client.on("project-host-state", (e: { projectPath: string; state: string }) =>
        states.push({ projectPath: e.projectPath, state: e.state })
      );
      return states;
    }

    it("announces a give-up and holds it for late readers until the reload lands", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;
      const loadB = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await loadB;
      const states = recordStates();

      h(0).emit("host-recovering", 1);
      h(0).emit("host-crash", 1);
      expect(states).toEqual([
        { projectPath: A, state: "recovering" },
        { projectPath: A, state: "fatal" },
      ]);
      expect(client.getHostDownState("/project-a")).toBe("fatal");
      expect(client.getHostDownState("/project-b")).toBeUndefined();

      h(0).manualRestart();
      await tick();
      const reloadReq = h(0).getLastRequest()!;
      expect(reloadReq.type).toBe("load-project");
      // Still down until the replacement has the project loaded again.
      expect(states.at(-1)?.state).toBe("fatal");
      expect(client.getHostDownState("/project-a")).toBe("fatal");

      const order: string[] = [];
      client.on("host-restarted", () => order.push("host-restarted"));
      client.on("project-host-state", () => order.push("project-host-state"));
      h(0).resolveRequest(reloadReq.requestId);
      await tick();
      expect(states.at(-1)).toEqual({ projectPath: A, state: "ready" });
      // The re-broker on host-restarted runs before views are told to refetch.
      expect(order).toEqual(["host-restarted", "project-host-state"]);
      expect(client.getHostDownState("/project-a")).toBeUndefined();
    });

    it("keeps the project down when the restart's reload fails", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      const states = recordStates();

      h(0).emit("host-recovering", 1);
      h(0).emit("restarted");
      await tick();
      h(0).rejectRequest(h(0).getLastRequest()!.requestId, new Error("reload failed"));
      await tick();
      expect(states.map((s) => s.state)).toEqual(["recovering"]);
      expect(client.getHostDownState("/project-a")).toBe("recovering");
    });

    it("announces a freshly spawned host for its project, so a view that saw its predecessor fail learns it is back", async () => {
      const states = recordStates();
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      expect(states).toEqual([{ projectPath: A, state: "ready" }]);
      expect(client.getHostDownState("/project-a")).toBeUndefined();
    });

    it("reports the project's host loaded only once it has the project, and not while it is down", async () => {
      const load = client.loadProject("/project-a", 1);
      expect(client.isProjectHostLoaded("/project-a")).toBe(false);
      await readyAndResolveLoad(0);
      await load;
      expect(client.isProjectHostLoaded("/project-a")).toBe(true);

      h(0).emit("host-recovering", 1);
      expect(client.isProjectHostLoaded("/project-a")).toBe(false);
      h(0).emit("restarted");
      await tick();
      expect(client.isProjectHostLoaded("/project-a")).toBe(false);
      h(0).resolveRequest(h(0).getLastRequest()!.requestId);
      await tick();
      expect(client.isProjectHostLoaded("/project-a")).toBe(true);
    });

    it("announces nothing when a host restarts that was never reported down", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      const states = recordStates();

      h(0).emit("restarted");
      await tick();
      h(0).resolveRequest(h(0).getLastRequest()!.requestId);
      await tick();
      expect(states).toEqual([]);
    });
  });

  describe("result-shaped state reads (#12174)", () => {
    const idFor = (p: string) => `id-for-${path.resolve(p)}`;

    it("names the serving project on a successful project-scoped read", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const promise = client.getAllStatesForProjectResultAsync("/project-a", idFor("/project-a"));
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a", name: "A" }] });

      expect(await promise).toEqual({
        status: "ok",
        projectId: idFor("/project-a"),
        states: [{ id: "wt-a", name: "A" }],
      });
    });

    it("reports an authoritative empty project, not an unavailable one", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const promise = client.getAllStatesForProjectResultAsync("/project-a", idFor("/project-a"));
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      h(0).resolveRequest(req.requestId, { states: [] });

      // The whole point: a live host that genuinely has no worktrees is a
      // successful answer, distinguishable from every failure below.
      expect(await promise).toEqual({
        status: "ok",
        projectId: idFor("/project-a"),
        states: [],
      });
    });

    it("reports project-unavailable for an unknown path, without contacting any host", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      expect(
        await client.getAllStatesForProjectResultAsync(
          "/no-such-project",
          idFor("/no-such-project")
        )
      ).toEqual({ status: "unavailable", reason: "project-unavailable" });
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("reports project-unavailable on an immutable-projectId mismatch", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      expect(
        await client.getAllStatesForProjectResultAsync("/project-a", idFor("/project-b"))
      ).toEqual({ status: "unavailable", reason: "project-unavailable" });
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("reports workspace-unavailable when no host serves the window yet", async () => {
      // Not project-unavailable: the window->project mapping is established at
      // the end of loadProject, so a window mid-open lands here and "the
      // workspace cannot answer yet" is the honest reason.
      expect(await client.getAllStatesResultAsync(99)).toEqual({
        status: "unavailable",
        reason: "workspace-unavailable",
      });
    });

    it("names the project a window-scoped read landed on", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const promise = client.getAllStatesResultAsync(1);
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a" }] });

      expect(await promise).toEqual({
        status: "ok",
        projectId: idFor("/project-a"),
        states: [{ id: "wt-a" }],
      });
    });

    it("keeps a window read labelled with the project it started on across a switch", async () => {
      // The race #12174 is really about. Start a read while window 1 is on A,
      // complete the switch to B with the state RPC still pending, then answer
      // it. The captured entry must still label the answer A — re-resolving the
      // window after the await would mislabel A's worktrees as B's, which is
      // strictly worse than the [] the old surface returned.
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const promise = client.getAllStatesResultAsync(1);
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(req).toBeDefined();

      const loadB = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await loadB;

      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a" }] });
      expect(await promise).toEqual({
        status: "ok",
        projectId: idFor("/project-a"),
        states: [{ id: "wt-a" }],
      });

      // And the switch invalidated the cache, so the next read reaches B rather
      // than replaying A's coalesced answer.
      const after = client.getAllStatesResultAsync(1);
      await tick();
      const reqB = h(1)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(reqB).toBeDefined();
      h(1).resolveRequest(reqB.requestId, { states: [{ id: "wt-b" }] });
      expect(await after).toMatchObject({ projectId: idFor("/project-b") });
    });

    it("reports workspace-unavailable when readiness fails, and never reads a partial map", async () => {
      const loadA = client.loadProject("/project-a", 1);
      h(0).simulateReady();
      await tick();
      const loadReq = h(0).getLastRequest()!;
      expect(loadReq.type).toBe("load-project");

      const promise = client.getAllStatesForProjectResultAsync("/project-a", idFor("/project-a"));
      await tick();

      h(0).rejectRequest(loadReq.requestId, new Error("load failed"));
      await loadA.catch(() => {});

      expect(await promise).toEqual({
        status: "unavailable",
        reason: "workspace-unavailable",
      });
      // "unknown", never a partial list — get-all-states was never sent.
      expect(
        h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "get-all-states")
      ).toHaveLength(0);
    });

    it("evicts a rejected read so the next call retries instead of replaying it", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const first = client.getAllStatesForProjectResultAsync("/project-a", idFor("/project-a"));
      await tick();
      const req1 = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      h(0).rejectRequest(req1.requestId, new Error("host down"));
      await expect(first).rejects.toThrow("host down");

      const second = client.getAllStatesForProjectResultAsync("/project-a", idFor("/project-a"));
      await tick();
      const req2 = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states")
        .at(-1)!;
      expect(req2.requestId).not.toBe(req1.requestId);
      h(0).resolveRequest(req2.requestId, { states: [] });
      expect(await second).toMatchObject({ status: "ok" });
    });
  });

  describe("active worktree id reads (#17069)", () => {
    const idFor = (p: string) => `id-for-${path.resolve(p)}`;
    const requestsOf = (host: MockHost, type: string) =>
      host.getAllRequests().filter((r: any) => r.type === type);

    it("asks the window's host for the id alone, never for every snapshot", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const idPromise = client.getActiveWorktreeIdForWindowAsync(1);
      await tick();
      const [req] = requestsOf(h(0), "get-active-worktree-id");
      expect(req).toBeDefined();
      h(0).resolveRequest(req.requestId, { worktreeId: "wt-a" });

      expect(await idPromise).toBe("wt-a");
      expect(requestsOf(h(0), "get-all-states")).toHaveLength(0);
    });

    it("answers null for a window no host serves, without contacting a host", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      expect(await client.getActiveWorktreeIdForWindowAsync(999)).toBeNull();
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("reads a project's own host even after its window was rebound", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;
      const loadB = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await loadB;

      const idPromise = client.getActiveWorktreeIdForProjectAsync(
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      const [req] = requestsOf(h(0), "get-active-worktree-id");
      expect(req).toBeDefined();
      h(0).resolveRequest(req.requestId, { worktreeId: "wt-a" });

      expect(await idPromise).toBe("wt-a");
      expect(requestsOf(h(1), "get-active-worktree-id")).toHaveLength(0);
    });

    it("answers null when the entry's projectId does not match the caller's", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      expect(
        await client.getActiveWorktreeIdForProjectAsync("/project-a", idFor("/project-b"))
      ).toBeNull();
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("waits for the initial load before reading, so a partial monitor map never answers", async () => {
      const loadA = client.loadProject("/project-a", 1);
      h(0).simulateReady();
      await tick();
      const loadReq = h(0).getLastRequest()!;
      expect(loadReq.type).toBe("load-project");

      const idPromise = client.getActiveWorktreeIdForProjectAsync(
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      expect(requestsOf(h(0), "get-active-worktree-id")).toHaveLength(0);

      h(0).resolveRequest(loadReq.requestId);
      await loadA;
      await tick();
      const [req] = requestsOf(h(0), "get-active-worktree-id");
      expect(req).toBeDefined();
      h(0).resolveRequest(req.requestId, { worktreeId: null });
      expect(await idPromise).toBeNull();
    });
  });

  describe("getAllStatesForProjectAsync", () => {
    // Mirrors the ProjectStore mock: entry.projectId is minted from
    // resolveProjectIdForPath(normalizedPath) at host construction.
    const idFor = (p: string) => `id-for-${path.resolve(p)}`;

    it("routes to the project's own host even after its window was rebound (#11366)", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      // Window 1 switches to project B — windowToProject now points at B,
      // exactly the state a backgrounded A view lives in.
      const loadB = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await loadB;

      const statesPromise = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(req).toBeDefined();
      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a", name: "A" }] });

      const result = await statesPromise;
      expect(result.map((s: any) => s.id)).toEqual(["wt-a"]);

      // B's host never saw a state query — no cross-project fan-out.
      const hostBStateReqs = h(1)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states");
      expect(hostBStateReqs).toHaveLength(0);
    });

    it("keeps a request started before a rebind on the originally resolved host", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      // Start the A-scoped query first, then COMPLETE the window's rebind to B
      // while the request is still in flight — the captured host must not be
      // re-resolved from the now-repointed window mapping.
      const statesPromise = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(req).toBeDefined();

      const loadB = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await loadB;

      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a" }] });
      expect((await statesPromise).map((s: any) => s.id)).toEqual(["wt-a"]);

      // B's host answered no state query on behalf of the pre-rebind request.
      const hostBStateReqs = h(1)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states");
      expect(hostBStateReqs).toHaveLength(0);
    });

    it("returns empty for an unknown project path without contacting any host", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      const result = await client.getAllStatesForProjectAsync(
        "/no-such-project",
        idFor("/no-such-project")
      );
      expect(result).toEqual([]);
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("returns empty when the entry's immutable projectId does not match the caller's", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      // A caller holding a different project identity but pointing at A's path
      // (e.g. its project row's path was rewritten) must not reach A's host.
      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      const result = await client.getAllStatesForProjectAsync("/project-a", idFor("/project-b"));
      expect(result).toEqual([]);
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("gates the initial load too — no read until the first load-project completes (#11387)", async () => {
      // Hydration's project-scoped prefetch can resolve the pool entry (created
      // synchronously by loadProject) before its initial load-project — and thus
      // the first syncMonitors populate — has finished. The read must wait.
      const loadA = client.loadProject("/project-a", 1);
      h(0).simulateReady();
      await tick();
      const loadReq = h(0).getLastRequest()!;
      expect(loadReq.type).toBe("load-project");

      const statesPromise = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      await tick();
      expect(
        h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "get-all-states")
      ).toHaveLength(0);

      // Complete the initial load; only now may the gated read fire.
      h(0).resolveRequest(loadReq.requestId);
      await loadA;
      await tick();
      const statesReq = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(statesReq).toBeDefined();
      h(0).resolveRequest(statesReq.requestId, { states: [{ id: "wt-a" }] });
      expect((await statesPromise).map((s: any) => s.id)).toEqual(["wt-a"]);
    });

    it("waits for host readiness before reading, so a resync never yields a partial list (#11387)", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      // Same crash-restart resync window as the window-scoped path — the
      // project-scoped read (the one hydration now uses, #11387) must gate on
      // the same readiness signal.
      h(0).emit("restarted");
      await tick();
      const reloadReq = h(0).getLastRequest()!;
      expect(reloadReq.type).toBe("load-project");

      const statesPromise = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      await tick();
      expect(
        h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "get-all-states")
      ).toHaveLength(0);

      h(0).resolveRequest(reloadReq.requestId);
      await tick();
      const statesReq = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      expect(statesReq).toBeDefined();
      h(0).resolveRequest(statesReq.requestId, { states: [{ id: "wt-a" }] });
      expect((await statesPromise).map((s: any) => s.id)).toEqual(["wt-a"]);
    });

    describe("readiness gate timeout", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      // Long enough that any sane hydration-facing deadline has elapsed, short
      // enough to stay well inside the host's 30s per-request budget — the gate
      // must give up inside this window rather than riding the host's timeout.
      // Not the deadline itself: the test asserts the behavior, not the number.
      const GATE_OBSERVATION_WINDOW_MS = 10_000;

      it("degrades to the unknown sentinel rather than stalling restore when the host never posts ready (#11387)", async () => {
        // A host that forks but hangs before posting "ready" leaves
        // currentReadyPromise pending forever (waitForReady carries no timeout),
        // and the pool entry is in the map from the moment loadProject is called
        // — so hydration's prefetch resolves this entry and waits on the gate.
        // Every PTY panel's restore awaits that prefetch, so an unbounded gate
        // means zero terminals restore for as long as it waits.
        const load = client.loadProject("/project-a", 1);
        void load.catch(() => {});
        expect(mockHosts).toHaveLength(1);

        const statesPromise = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
        let resolved: any = undefined;
        void statesPromise.then((r) => {
          resolved = r;
        });

        // While the populate is genuinely in flight the gate holds: no read of a
        // possibly-partial monitor map.
        await vi.advanceTimersByTimeAsync(0);
        expect(resolved).toBeUndefined();

        await vi.advanceTimersByTimeAsync(GATE_OBSERVATION_WINDOW_MS);

        // Gate gave up: "unknown" ([] — #11234), so restore keeps every panel's
        // saved worktreeId instead of re-homing it, and the partial map was
        // never read — get-all-states is never sent.
        expect(resolved).toEqual([]);
        expect(await statesPromise).toEqual([]);
        expect(
          h(0)
            .getAllRequests()
            .filter((r: any) => r.type === "get-all-states")
        ).toHaveLength(0);
      });

      // #11650's guard reads the verdict, so the gate has to give up into
      // "unknown" here rather than "no repository". A `false` would tell
      // hydration a real repository has no worktrees every time its host was
      // merely slow — exactly the #11234 regression the empty list above is
      // shaped to avoid, but arriving through the new field instead.
      it("gives up into the unknown verdict, never a false one, when the host never posts ready", async () => {
        const load = client.loadProject("/project-a", 1);
        void load.catch(() => {});
        expect(mockHosts).toHaveLength(1);

        const resultPromise = client.getAllStatesWithGitBackedForProjectAsync(
          "/project-a",
          idFor("/project-a")
        );
        let resolved: any = undefined;
        void resultPromise.then((r) => {
          resolved = r;
        });

        await vi.advanceTimersByTimeAsync(0);
        expect(resolved).toBeUndefined();

        await vi.advanceTimersByTimeAsync(GATE_OBSERVATION_WINDOW_MS);

        expect(await resultPromise).toEqual({ states: [], gitBacked: null });
        expect(
          h(0)
            .getAllRequests()
            .filter((r: any) => r.type === "get-all-states")
        ).toHaveLength(0);
      });
    });

    it("normalizes the path before keying — equivalent spellings share one request", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const p1 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      const p2 = client.getAllStatesForProjectAsync("/project-a/", idFor("/project-a"));
      const p3 = client.getAllStatesForProjectAsync("/other/../project-a", idFor("/project-a"));
      expect(p2).toBe(p1);
      expect(p3).toBe(p1);

      await tick();
      const reqs = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states");
      expect(reqs).toHaveLength(1);
      h(0).resolveRequest(reqs[0].requestId, { states: [{ id: "wt-a" }] });
      await p1;
    });

    it("evicts the in-flight entry on error so the next call retries", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const p1 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      await tick();
      const req1 = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states")[0];
      h(0).rejectRequest(req1.requestId, new Error("host crashed"));
      await expect(p1).rejects.toThrow("host crashed");

      // Immediately after the error a fresh promise (and request) is issued —
      // a cached rejection here would fail every file-browser retry for 150ms.
      const p2 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      expect(p2).not.toBe(p1);
      await tick();
      const req2 = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states")[1];
      h(0).resolveRequest(req2.requestId, { states: [{ id: "wt-ok" }] });
      expect(await p2).toEqual([{ id: "wt-ok" }]);
    });

    it("coalesces concurrent calls per project path, separately per project", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const loadB = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await loadB;

      const p1 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      const p2 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      const p3 = client.getAllStatesForProjectAsync("/project-b", idFor("/project-b"));
      expect(p1).toBe(p2);
      expect(p3).not.toBe(p1);

      await tick();
      const reqA = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states");
      expect(reqA).toHaveLength(1);
      h(0).resolveRequest(reqA[0].requestId, { states: [{ id: "wt-a" }] });
      const reqB = h(1)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states");
      expect(reqB).toHaveLength(1);
      h(1).resolveRequest(reqB[0].requestId, { states: [{ id: "wt-b" }] });

      expect(await p1).toEqual([{ id: "wt-a" }]);
      expect(await p3).toEqual([{ id: "wt-b" }]);
    });
  });

  // #11650. Hydration cannot read an empty list as "this folder has no
  // repository" — the same `[]` also means "no host yet" and "readiness gate
  // timed out". These cases pin which of those the envelope distinguishes.
  describe("getAllStatesWithGitBackedForProjectAsync", () => {
    const idFor = (p: string) => `id-for-${path.resolve(p)}`;

    it("passes the host's verdict through beside the states", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const resultPromise = client.getAllStatesWithGitBackedForProjectAsync(
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      h(0).resolveRequest(req.requestId, { states: [], gitBacked: false });

      expect(await resultPromise).toEqual({ states: [], gitBacked: false });
    });

    // The distinction the whole fix rests on: same empty list, opposite verdict.
    it("reports unknown, not false, when no host has classified the path", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      const result = await client.getAllStatesWithGitBackedForProjectAsync(
        "/no-such-project",
        idFor("/no-such-project")
      );
      expect(result).toEqual({ states: [], gitBacked: null });
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    // A host predating the field omits it. Degrading to `null` keeps the
    // permissive #11234 path; a `false` here would strip a real repo's state.
    it("reports unknown when the host omits the field", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const resultPromise = client.getAllStatesWithGitBackedForProjectAsync(
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-all-states")!;
      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a" }] });

      expect(await resultPromise).toEqual({ states: [{ id: "wt-a" }], gitBacked: null });
    });

    // The array-shaped method hands the same promise back to concurrent callers
    // and several tests above assert that identity. Deriving one method from the
    // other with `.then()` would quietly break it, so the two coalesce apart.
    it("does not disturb the array-shaped method's promise identity", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      void client.getAllStatesWithGitBackedForProjectAsync("/project-a", idFor("/project-a"));
      const p1 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      const p2 = client.getAllStatesForProjectAsync("/project-a", idFor("/project-a"));
      expect(p2).toBe(p1);

      await tick();
      for (const req of h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states")) {
        h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a" }], gitBacked: true });
      }
      expect(await p1).toEqual([{ id: "wt-a" }]);
    });
  });

  // Terminal spawn asks this before trusting a request that claims a worktree
  // belongs to a project (#11653). The tri-state is the contract: only `false`
  // is evidence of a mismatch, `null` means the question could not be answered
  // and the caller must not treat it as an accusation.
  // A delete main puts to the person itself with no view open (#13501) reads
  // what it would discard from the project's own host.
  describe("getDeletePreview", () => {
    const idFor = (p: string) => `id-for-${path.resolve(p)}`;

    it("asks the project's own host for the delete's three reads, and returns them", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const pending = client.getDeletePreview("/project-a", idFor("/project-a"), "wt-a");
      await tick();
      const req = h(0)
        .getAllRequests()
        .find((r: any) => r.type === "get-delete-preview")!;
      expect(req.worktreeId).toBe("wt-a");
      h(0).resolveRequest(req.requestId, {
        type: "delete-preview-result",
        requestId: req.requestId,
        changes: null,
        risk: "unreadable",
        teardown: null,
        success: true,
      });

      await expect(pending).resolves.toEqual({ changes: null, risk: "unreadable", teardown: null });
    });

    it("asks nobody for a project it doesn't hold, or whose identity doesn't match", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;
      const callsBefore = h(0).sendWithResponse.mock.calls.length;

      await expect(
        client.getDeletePreview("/no-such-project", idFor("/no-such-project"), "wt-a")
      ).resolves.toBeNull();
      await expect(
        client.getDeletePreview("/project-a", idFor("/project-b"), "wt-a")
      ).resolves.toBeNull();
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });
  });

  describe("isWorktreeOwnedByProject", () => {
    const idFor = (p: string) => `id-for-${path.resolve(p)}`;

    const monitorReqs = (hostIndex: number) =>
      h(hostIndex)
        .getAllRequests()
        .filter((r: any) => r.type === "get-monitor");

    it("returns true when the project's own host answers with the requested monitor", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-a",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      const req = monitorReqs(0)[0];
      expect(req.worktreeId).toBe("wt-a");
      h(0).resolveRequest(req.requestId, { state: { id: "wt-a", name: "A" } });

      expect(await ownedPromise).toBe(true);
    });

    // The disowning that makes the whole check worth doing — and it takes
    // corroboration: A disclaims the id AND B positively claims it.
    it("returns false when the named project disclaims an id another project claims", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const loadB = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await loadB;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-belonging-to-b",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      h(0).resolveRequest(monitorReqs(0)[0].requestId, { state: null });
      await tick();
      h(1).resolveRequest(monitorReqs(1)[0].requestId, {
        state: { id: "wt-belonging-to-b" },
      });

      expect(await ownedPromise).toBe(false);
    });

    // The heart of the soundness argument: creation spells a worktree id with
    // `realpath` while enumeration spells it with `pathResolve`, so a project
    // can genuinely own a worktree whose id is missing from its map. Nobody
    // else claiming it means the spelling diverged, not that it was stolen.
    it("returns unknown, not false, when the id is simply unclaimed everywhere", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const loadB = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await loadB;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "/symlinked/spelling/of/wt-a",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      h(0).resolveRequest(monitorReqs(0)[0].requestId, { state: null });
      await tick();
      h(1).resolveRequest(monitorReqs(1)[0].requestId, { state: null });

      expect(await ownedPromise).toBeNull();
    });

    // With nothing to corroborate against, a disclaim cannot become a verdict.
    it("returns unknown when the named project is the only one loaded", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-unknown",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      h(0).resolveRequest(monitorReqs(0)[0].requestId, { state: null });

      expect(await ownedPromise).toBeNull();
    });

    // Asks about the SECOND-loaded project on purpose: querying about the
    // first would also pass for an implementation that just takes whichever
    // host happens to be first in the pool.
    it("asks only the named project's host, never the others", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const loadB = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await loadB;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-b",
        "/project-b",
        idFor("/project-b")
      );
      await tick();

      expect(monitorReqs(0)).toHaveLength(0);
      expect(monitorReqs(1)).toHaveLength(1);
      h(1).resolveRequest(monitorReqs(1)[0].requestId, { state: { id: "wt-b" } });
      expect(await ownedPromise).toBe(true);
    });

    it("returns unknown for a path no host is loaded for, without contacting any host", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      const owned = await client.isWorktreeOwnedByProject(
        "wt-a",
        "/no-such-project",
        idFor("/no-such-project")
      );

      expect(owned).toBeNull();
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    // Same immutable-identity rule getAllStatesForProjectAsync enforces: a
    // project row's path is mutable, so a path alone is not an identity.
    it("returns unknown when the entry's immutable projectId does not match", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const callsBefore = h(0).sendWithResponse.mock.calls.length;
      const owned = await client.isWorktreeOwnedByProject(
        "wt-a",
        "/project-a",
        idFor("/project-b")
      );

      expect(owned).toBeNull();
      expect(h(0).sendWithResponse.mock.calls.length).toBe(callsBefore);
    });

    it("returns unknown when the host errors", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-a",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      h(0).rejectRequest(monitorReqs(0)[0].requestId, new Error("host crashed"));

      expect(await ownedPromise).toBeNull();
    });

    // Only an explicit `state: null` is a disowning. A reply that merely lacks
    // the field never reached that conclusion, so collapsing the two (`!state`
    // instead of `=== null`) would let a malformed response supply half of a
    // `false` verdict. Project B is loaded and DOES claim the id, so a
    // conflating implementation would return false here — without a
    // corroborator both paths return null and the test proves nothing.
    it.each([
      ["a state field explicitly set to undefined", { state: undefined }],
      ["a reply with no state field at all", {}],
    ])("returns unknown, not false, for %s", async (_label, reply) => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const loadB = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await loadB;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-a",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      h(0).resolveRequest(monitorReqs(0)[0].requestId, reply);
      await tick();
      if (monitorReqs(1).length > 0) {
        h(1).resolveRequest(monitorReqs(1)[0].requestId, { state: { id: "wt-a" } });
      }

      expect(await ownedPromise).toBeNull();
    });

    // A reply about a different worktree answers a question we didn't ask —
    // neither a confirmation nor an accusation.
    it("returns unknown when the host answers about a different worktree", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-a",
        "/project-a",
        idFor("/project-a")
      );
      await tick();
      h(0).resolveRequest(monitorReqs(0)[0].requestId, { state: { id: "wt-something-else" } });

      expect(await ownedPromise).toBeNull();
    });

    // The check rides terminal spawn, so it must give up far sooner than the
    // host's 30s per-request budget rather than becoming a latency floor.
    it("bounds the round trip well inside the host's per-request budget", async () => {
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await loadA;

      const ownedPromise = client.isWorktreeOwnedByProject(
        "wt-a",
        "/project-a",
        idFor("/project-a")
      );
      await tick();

      const monitorCall = h(0).sendWithResponse.mock.calls.find(
        ([req]: any) => req.type === "get-monitor"
      )!;
      // `?? 0` so a budget that was never passed at all fails the lower bound
      // rather than blowing up the comparison.
      const timeoutMs = monitorCall[1] ?? 0;
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThan(1_000);

      h(0).resolveRequest(monitorCall[0].requestId, { state: { id: "wt-a" } });
      await ownedPromise;
    });

    describe("readiness gate", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      // Long enough that any spawn-facing deadline has elapsed, short enough to
      // prove the gate is not riding the 5s hydration bound. Asserts behavior,
      // not the constant.
      const SPAWN_OBSERVATION_WINDOW_MS = 2_000;

      it("gives up as unknown when the host never becomes ready, and never reads its partial map", async () => {
        const load = client.loadProject("/project-a", 1);
        void load.catch(() => {});
        expect(mockHosts).toHaveLength(1);

        let settled: any = "pending";
        void client
          .isWorktreeOwnedByProject("wt-a", "/project-a", idFor("/project-a"))
          .then((r) => {
            settled = r;
          });

        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe("pending");

        await vi.advanceTimersByTimeAsync(SPAWN_OBSERVATION_WINDOW_MS);

        // Unknown, not a mismatch — a spawn must not lose its worktree stamp
        // just because the host was still warming up (#11131, #11235).
        expect(settled).toBeNull();
        expect(monitorReqs(0)).toHaveLength(0);
      });

      // The budget is one deadline shared by the readiness gate and the round
      // trip, not one each — time spent waiting for readiness must come out of
      // what the request gets, or a warming host could cost double.
      it("charges time spent waiting for readiness against the request's budget", async () => {
        const loadA = client.loadProject("/project-a", 1);
        h(0).simulateReady();
        await vi.advanceTimersByTimeAsync(0);
        h(0).resolveRequest(h(0).getLastRequest()!.requestId);
        await loadA;

        // Baseline: a check against an already-ready host spends nothing on the
        // gate, so the request gets essentially the whole budget.
        const baselinePromise = client.isWorktreeOwnedByProject(
          "wt-a",
          "/project-a",
          idFor("/project-a")
        );
        await vi.advanceTimersByTimeAsync(0);
        const baselineCall = h(0).sendWithResponse.mock.calls.find(
          ([req]: any) => req.type === "get-monitor"
        )!;
        h(0).resolveRequest(baselineCall[0].requestId, { state: { id: "wt-a" } });
        await baselinePromise;

        // Now restart the host so the next check has to wait on readiness, and
        // burn part of the budget before the gate opens.
        h(0).emit("restarted");
        await vi.advanceTimersByTimeAsync(0);
        const reloadReq = h(0).getLastRequest()!;

        const delayedPromise = client.isWorktreeOwnedByProject(
          "wt-a",
          "/project-a",
          idFor("/project-a")
        );
        await vi.advanceTimersByTimeAsync(50);
        h(0).resolveRequest(reloadReq.requestId);
        await vi.advanceTimersByTimeAsync(0);

        const delayedCall = h(0)
          .sendWithResponse.mock.calls.filter(([req]: any) => req.type === "get-monitor")
          .at(-1)!;
        expect(delayedCall[1] ?? 0).toBeLessThan(baselineCall[1] ?? 0);

        h(0).resolveRequest(delayedCall[0].requestId, { state: { id: "wt-a" } });
        await delayedPromise;
      });

      it("leaves no readiness timer behind once it settles", async () => {
        // `readyAndResolveLoad` awaits a real setTimeout, which never fires
        // under fake timers — drive the load through the fake clock instead.
        const loadA = client.loadProject("/project-a", 1);
        h(0).simulateReady();
        await vi.advanceTimersByTimeAsync(0);
        h(0).resolveRequest(h(0).getLastRequest()!.requestId);
        await loadA;

        const ownedPromise = client.isWorktreeOwnedByProject(
          "wt-a",
          "/project-a",
          idFor("/project-a")
        );
        await vi.advanceTimersByTimeAsync(0);
        h(0).resolveRequest(monitorReqs(0)[0].requestId, { state: { id: "wt-a" } });
        expect(await ownedPromise).toBe(true);

        // The gate's timeout must be cleared on the success path, not left to
        // fire against an already-settled race.
        expect(vi.getTimerCount()).toBe(0);
      });
    });
  });

  describe("singleflight cache", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function readyAndResolveLoadFake(hostIndex: number): Promise<void> {
      h(hostIndex).simulateReady();
      await vi.advanceTimersByTimeAsync(0);
      const req = h(hostIndex).getLastRequest()!;
      h(hostIndex).resolveRequest(req.requestId);
      await vi.advanceTimersByTimeAsync(0);
    }

    it("concurrent calls return the same Promise", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load;

      const p1 = client.getAllStatesAsync(1);
      const p2 = client.getAllStatesAsync(1);
      expect(p1).toBe(p2);

      await vi.advanceTimersByTimeAsync(0);
      const req = h(0).getLastRequest()!;
      expect(h(0).sendWithResponse).toHaveBeenCalledTimes(2); // 1 load + 1 get-all-states
      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-1" }] });

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual([{ id: "wt-1" }]);
      expect(r2).toEqual([{ id: "wt-1" }]);
    });

    it("creates new Promise after TTL expires", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load;

      const p1 = client.getAllStatesAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      const req1 = h(0).getLastRequest()!;
      h(0).resolveRequest(req1.requestId, { states: [{ id: "wt-1" }] });
      await vi.advanceTimersByTimeAsync(0);

      // Before TTL: same Promise
      const p2 = client.getAllStatesAsync(1);
      expect(p2).toBe(p1);

      // Advance past TTL
      await vi.advanceTimersByTimeAsync(150);

      // After TTL: new Promise
      const p3 = client.getAllStatesAsync(1);
      expect(p3).not.toBe(p1);

      await vi.advanceTimersByTimeAsync(0);
      const req2 = h(0).getLastRequest()!;
      h(0).resolveRequest(req2.requestId, { states: [{ id: "wt-2" }] });
      const r3 = await p3;
      expect(r3).toEqual([{ id: "wt-2" }]);
    });

    it("evicts immediately on error allowing retry", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load;

      const p1 = client.getAllStatesAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      const req1 = h(0).getLastRequest()!;
      h(0).rejectRequest(req1.requestId, new Error("host crashed"));
      await expect(p1).rejects.toThrow("host crashed");

      // Immediately after error: new Promise (not cached)
      const p2 = client.getAllStatesAsync(1);
      expect(p2).not.toBe(p1);

      await vi.advanceTimersByTimeAsync(0);
      const req2 = h(0).getLastRequest()!;
      h(0).resolveRequest(req2.requestId, { states: [{ id: "wt-ok" }] });
      const r2 = await p2;
      expect(r2).toEqual([{ id: "wt-ok" }]);
    });

    it("project-scoped cache also expires after TTL", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load;

      const projectId = `id-for-${path.resolve("/project-a")}`;
      const p1 = client.getAllStatesForProjectAsync("/project-a", projectId);
      await vi.advanceTimersByTimeAsync(0);
      const req1 = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states")[0];
      h(0).resolveRequest(req1.requestId, { states: [{ id: "wt-1" }] });
      await vi.advanceTimersByTimeAsync(0);

      // Before TTL: same Promise
      const p2 = client.getAllStatesForProjectAsync("/project-a", projectId);
      expect(p2).toBe(p1);

      // After TTL: new Promise, new host request
      await vi.advanceTimersByTimeAsync(150);
      const p3 = client.getAllStatesForProjectAsync("/project-a", projectId);
      expect(p3).not.toBe(p1);

      await vi.advanceTimersByTimeAsync(0);
      const req2 = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "get-all-states")[1];
      h(0).resolveRequest(req2.requestId, { states: [{ id: "wt-2" }] });
      expect(await p3).toEqual([{ id: "wt-2" }]);
    });

    it("different windowIds get separate cache entries", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoadFake(1);
      await load2;

      const p1 = client.getAllStatesAsync(1);
      const p2 = client.getAllStatesAsync(2);
      expect(p1).not.toBe(p2);

      await vi.advanceTimersByTimeAsync(0);
      const req1 = h(0).getLastRequest()!;
      const req2 = h(1).getLastRequest()!;
      h(0).resolveRequest(req1.requestId, { states: [{ id: "wt-a" }] });
      h(1).resolveRequest(req2.requestId, { states: [{ id: "wt-b" }] });

      expect(await p1).toEqual([{ id: "wt-a" }]);
      expect(await p2).toEqual([{ id: "wt-b" }]);
    });
  });

  describe("blue-green swap", () => {
    it("does not release old host until new host is ready", async () => {
      // Load project A on window 1
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      // Start switching to project B — do NOT resolve yet
      const load2 = client.loadProject("/project-b", 1);
      expect(mockHosts).toHaveLength(2);

      // During init, old host should NOT be disposed
      expect(h(0).dispose).not.toHaveBeenCalled();

      // Window should still be mapped to project A during the swap
      const statesPromise = client.getAllStatesAsync(1);
      await tick();
      const req = h(0).getLastRequest()!;
      expect(req.type).toBe("get-all-states");
      h(0).resolveRequest(req.requestId, { states: [{ id: "wt-a" }] });
      const result = await statesPromise;
      expect(result).toHaveLength(1);

      // Now complete the new host init
      await readyAndResolveLoad(1);
      await load2;

      // After swap, window should now route to project B
      const statesPromise2 = client.getAllStatesAsync(1);
      await tick();
      const req2 = h(1).getLastRequest()!;
      expect(req2.type).toBe("get-all-states");
      h(1).resolveRequest(req2.requestId, { states: [{ id: "wt-b" }] });
      const result2 = await statesPromise2;
      expect(result2).toHaveLength(1);
      expect(result2[0].id).toBe("wt-b");
    });

    it("preserves old project when new host init fails", async () => {
      // Load project A on window 1
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      // Start switching to project B
      const load2 = client.loadProject("/project-b", 1);
      expect(mockHosts).toHaveLength(2);

      // Simulate ready, then reject the load-project request
      h(1).simulateReady();
      await tick();
      const req = h(1).getLastRequest()!;
      expect(req.type).toBe("load-project");
      h(1).rejectRequest(req.requestId, new Error("Load failed"));

      await expect(load2).rejects.toThrow("Load failed");

      // Window should still route to project A (blue-green: old host preserved)
      const statesPromise = client.getAllStatesAsync(1);
      await tick();
      const statesReq = h(0).getLastRequest()!;
      expect(statesReq.type).toBe("get-all-states");
      h(0).resolveRequest(statesReq.requestId, { states: [{ id: "wt-a" }] });
      const result = await statesPromise;
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("wt-a");

      // Old host should NOT be disposed
      expect(h(0).dispose).not.toHaveBeenCalled();
    });

    it("handles rapid A→B→C switching — B is discarded", async () => {
      // Load project A
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      // Start switch to B (don't resolve yet)
      const load2 = client.loadProject("/project-b", 1);
      expect(mockHosts).toHaveLength(2);

      // Start switch to C before B finishes
      const load3 = client.loadProject("/project-c", 1);
      expect(mockHosts).toHaveLength(3);

      // Resolve B first — B completes and window routes to B
      await readyAndResolveLoad(1);
      await load2;

      // Then resolve C — C completes and window switches from B to C
      await readyAndResolveLoad(2);
      await load3;

      // B's host gets scheduled for cleanup (grace timeout) since no windows reference it
      // Window should route to project C (last loadProject wins)
      const statesPromise = client.getAllStatesAsync(1);
      await tick();
      const req = h(2).getLastRequest()!;
      expect(req.type).toBe("get-all-states");
      h(2).resolveRequest(req.requestId, { states: [{ id: "wt-c" }] });
      const result = await statesPromise;
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("wt-c");
    });
  });

  describe("held kept-stores warnings (#18440)", () => {
    const retained = {
      type: "worktree-prune-retained",
      entries: [
        {
          adminDir: "/project-a/.git/worktrees/wt",
          worktreePath: "/project-a-wt",
          loss: "1 submodule commit that exists nowhere else (abc subj)",
        },
      ],
    };
    const toastCalls = (wc: ReturnType<typeof createMockWebContents>) =>
      wc.send.mock.calls.filter(([channel]) => channel === CHANNELS.NOTIFICATION_SHOW_TOAST);

    it("shows a warning from before the view attached once a view attaches", async () => {
      const wc = createMockWebContents();
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      h(0).emit("host-event", retained);
      client.attachDirectPort(1, wc as any);

      expect(toastCalls(wc)).toHaveLength(1);
    });

    it("shows a warning at once to a view already attached", async () => {
      const wc = createMockWebContents();
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      h(0).emit("host-event", retained);

      expect(toastCalls(wc)).toHaveLength(1);
    });

    it("reaches a view of the project re-added under a new id while its host stayed warm", async () => {
      const wc = createMockWebContents();
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      // Removed and added back: the registry and the view carry a new id, the
      // warm host the one it was spawned with.
      const resolveId = vi.mocked(projectStore.resolveProjectIdForPath);
      resolveId.mockImplementation(() => "re-added-id");
      setWindowRegistry({
        getByWebContentsId: () => ({
          services: { projectViewManager: { getProjectIdForWebContents: () => "re-added-id" } },
        }),
      } as unknown as WindowRegistry);
      try {
        h(0).emit("host-event", retained);
        expect(toastCalls(wc)).toHaveLength(1);
      } finally {
        resolveId.mockImplementation((p: string) => `id-for-${p}`);
        setWindowRegistry(null as unknown as WindowRegistry);
      }
    });
  });

  describe("host event routing", () => {
    it("does not relay worktree-update to renderers (delivered via the per-view port)", async () => {
      // The workspace host fans worktree-update directly to each per-view
      // worktree MessagePort; a second main-relayed events:push copy doubled
      // the renderer-bound serialization for the heaviest worktree stream.
      const wc = createMockWebContents();

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      h(0).emit("host-event", {
        type: "worktree-update",
        worktree: { id: "wt-1", path: "/a/wt", name: "wt", branch: "main" },
      });

      expect(wc.send).not.toHaveBeenCalled();
    });

    it("emits top-level worktree-update event so plugin subscribers can observe", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const listener = vi.fn();
      client.on("worktree-update", listener);

      h(0).emit("host-event", {
        type: "worktree-update",
        worktree: { id: "wt-1", path: "/a/wt", name: "wt", branch: "main" },
      });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({
        worktree: expect.objectContaining({ id: "wt-1" }),
        projectPath: path.resolve("/project-a"),
      });
    });

    it("emits top-level worktree-removed event when a worktree is removed", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const listener = vi.fn();
      client.on("worktree-removed", listener);

      h(0).emit("host-event", {
        type: "worktree-removed",
        worktreeId: "wt-1",
      });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({
        worktreeId: "wt-1",
        projectPath: path.resolve("/project-a"),
        projectId: `id-for-${path.resolve("/project-a")}`,
      });
    });

    it("emits the plugin-bus worktree-activated exactly once for a non-silent activation (#9945)", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const listener = vi.fn();
      client.on("worktree-activated", listener);

      // Non-silent Main-originated activation.
      const activatePromise = client.setActiveWorktree("wt-1", 1);
      await tick();
      const setActiveReq = h(0)
        .getAllRequests()
        .find((r) => r.type === "set-active");
      expect(setActiveReq).toBeDefined();
      // The host's silent flag must propagate so the router can gate on it.
      expect(setActiveReq).toMatchObject({ silent: undefined });
      h(0).resolveRequest(setActiveReq!.requestId, { success: true });
      await activatePromise;

      // WorkspaceClient itself must NOT emit on the plugin bus — that was the
      // duplicate source. At this point (before the host round-trip) the bus is
      // silent.
      expect(listener).not.toHaveBeenCalled();

      // The host always round-trips a `worktree-activated` event for every
      // successful set-active; the router is the SOLE plugin-bus source.
      h(0).emit("host-event", {
        type: "worktree-activated",
        worktreeId: "wt-1",
        silent: undefined,
      });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({
        worktreeId: "wt-1",
        projectPath: path.resolve("/project-a"),
      });
    });

    it("does not emit worktree-activated when setActiveWorktree is silent", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const listener = vi.fn();
      client.on("worktree-activated", listener);

      const activatePromise = client.setActiveWorktree("wt-1", 1, { silent: true });
      await tick();
      const setActiveReq = h(0)
        .getAllRequests()
        .find((r) => r.type === "set-active");
      // The silent flag must reach the host so its round-trip event carries it
      // and the router suppresses the bus emit.
      expect(setActiveReq).toMatchObject({ silent: true });
      h(0).resolveRequest(setActiveReq!.requestId, { success: true });
      await activatePromise;

      // Router suppresses the silent host round-trip too.
      h(0).emit("host-event", {
        type: "worktree-activated",
        worktreeId: "wt-1",
        silent: true,
      });

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("early windowId detachment during project switch", () => {
    it("prevents old host events from reaching renderer during new host init", async () => {
      const wcA = createMockWebContents();

      // Load project A
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;
      client.attachDirectPort(1, wcA as any);

      // Start switching to project B (don't resolve yet)
      const load2 = client.loadProject("/project-b", 1);
      expect(mockHosts).toHaveLength(2);

      // Window stays mapped to project A during B's init (blue-green: old host
      // continues serving until new host is ready). Events from A still reach
      // the renderer via directPortViews — this is by design for reliability.
      wcA.send.mockClear();
      h(0).emit("host-event", { type: "worktree-removed", worktreeId: "wt-a" });

      expect(wcA.send).toHaveBeenCalled();

      // Complete B's init — window now routes to B
      await readyAndResolveLoad(1);
      await load2;

      // After swap, old host A events should no longer reach the view
      // because releaseOldProject cleaned up directPortViews for destroyed entries.
      // Note: wcA is still in entryA.directPortViews (it's not destroyed), so
      // events still reach it — but they only go to project A's own view, not B's.
      const wcB = createMockWebContents();
      client.attachDirectPort(1, wcB as any);

      wcB.send.mockClear();
      h(0).emit("host-event", { type: "worktree-removed", worktreeId: "wt-a2" });

      // Project A's events should NOT reach project B's view
      expect(wcB.send).not.toHaveBeenCalled();
    });

    it("restores old host event routing when new host init fails", async () => {
      const wcA = createMockWebContents();

      // Load project A
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;
      client.attachDirectPort(1, wcA as any);

      // Start switching to project B
      const load2 = client.loadProject("/project-b", 1);

      // Fail B's init
      h(1).simulateReady();
      await tick();
      const req = h(1).getLastRequest()!;
      h(1).rejectRequest(req.requestId, new Error("Init failed"));
      await expect(load2).rejects.toThrow("Init failed");

      // Old host (A) events should work — wcA is still in entryA.directPortViews
      wcA.send.mockClear();
      h(0).emit("host-event", { type: "worktree-removed", worktreeId: "wt-a" });

      expect(wcA.send).toHaveBeenCalled();
    });

    it("A→B→A cached reactivation: B events do not reach A view", async () => {
      const wcA = createMockWebContents();
      const wcB = createMockWebContents();

      // Load project A in window 1
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;
      client.attachDirectPort(1, wcA as any);

      // Switch window 1 to project B
      const load2 = client.loadProject("/project-b", 1);
      await readyAndResolveLoad(1);
      await load2;
      client.attachDirectPort(1, wcB as any);

      // Switch window 1 back to project A (cached reactivation)
      // loadProject finds the existing entryA, re-attaches window 1
      await client.loadProject("/project-a", 1);
      // Re-attach direct port for A (simulates what projectCrud does)
      client.attachDirectPort(1, wcA as any);

      wcA.send.mockClear();
      wcB.send.mockClear();

      // Project B emits an event — should NOT reach A's view
      h(1).emit("host-event", { type: "worktree-removed", worktreeId: "wt-b" });

      expect(wcA.send).not.toHaveBeenCalled();
      // B's view should still get its own events via directPortViews
      expect(wcB.send).toHaveBeenCalled();

      // Project A emits an event — should reach A's view
      wcA.send.mockClear();
      h(0).emit("host-event", { type: "worktree-removed", worktreeId: "wt-a" });

      expect(wcA.send).toHaveBeenCalled();
      expect(wcB.send).toHaveBeenCalledTimes(1); // only the earlier B event
    });

    it("loadProject resolves without error", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await expect(load).resolves.toBe("cold");
    });
  });

  describe("broadcast methods", () => {
    it("pauseHealthCheck fans out to all hosts", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      client.pauseHealthCheck();

      expect(h(0).pauseHealthCheck).toHaveBeenCalled();
      expect(h(1).pauseHealthCheck).toHaveBeenCalled();
    });

    it("updateForgeCredentials sends to all hosts", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      client.updateForgeCredentials("daintree.github.github", {
        kind: "bearer",
        value: "test-token",
      });

      expect(h(0).send).toHaveBeenCalledWith({
        type: "update-forge-credentials",
        providerId: "daintree.github.github",
        credentials: { kind: "bearer", value: "test-token" },
      });
    });
  });

  describe("dispose", () => {
    it("disposes all host processes", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      client.dispose();

      expect(h(0).dispose).toHaveBeenCalled();
      expect(h(1).dispose).toHaveBeenCalled();
    });

    it("rejects loadProject after dispose", async () => {
      client.dispose();
      await expect(client.loadProject("/project-a", 1)).rejects.toThrow("disposed");
    });
  });

  describe("isReady", () => {
    it("returns true when no entries exist and not disposed", () => {
      expect(client.isReady()).toBe(true);
    });

    it("returns false after dispose", () => {
      client.dispose();
      expect(client.isReady()).toBe(false);
    });

    it("returns true when at least one host is ready", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      expect(client.isReady()).toBe(true);
    });
  });

  describe("resolveHostForPath", () => {
    it("routes listBranches to the correct host by path", async () => {
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      const branchesPromise = client.listBranches("/project-a");
      await tick();
      const req = h(0).getLastRequest()!;
      expect(req.type).toBe("list-branches");
      h(0).resolveRequest(req.requestId, { branches: [{ name: "main" }] });

      const result = await branchesPromise;
      expect(result).toHaveLength(1);

      const hostBReqs = h(1)
        .getAllRequests()
        .filter((r: any) => r.type === "list-branches");
      expect(hostBReqs).toHaveLength(0);
    });

    it("carries the whole fetch to the owning host, remote and refspec included", async () => {
      // Both are resolved in main so the workspace host stays forge-neutral
      // (#11747, #12324); dropping either here silently reverts the fetch to
      // `origin pull/<n>/head`. Two hosts are loaded because the pool falls
      // back to its only host when one is loaded, which would let a wrong
      // lookup still look correct.
      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      const fetchPromise = client.fetchPRBranch(
        "/project-b",
        42,
        "feature/x",
        "upstream",
        "refs/merge-requests/42/head:feature/x"
      );
      await tick();
      const req = h(1).getLastRequest()! as any;
      expect(req).toMatchObject({
        type: "fetch-pr-branch",
        rootPath: "/project-b",
        prNumber: 42,
        headRefName: "feature/x",
        remoteName: "upstream",
        refspec: "refs/merge-requests/42/head:feature/x",
      });
      h(1).resolveRequest(req.requestId, {});
      await fetchPromise;

      const hostAFetches = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "fetch-pr-branch");
      expect(hostAFetches).toHaveLength(0);
    });

    it("omits both when the caller resolved neither", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const fetchPromise = client.fetchPRBranch("/project-a", 42, "feature/x");
      await tick();
      const req = h(0).getLastRequest()! as any;
      expect(req.type).toBe("fetch-pr-branch");
      expect(req.remoteName).toBeUndefined();
      expect(req.refspec).toBeUndefined();
      h(0).resolveRequest(req.requestId, {});

      await fetchPromise;
    });

    it("resolves child paths to parent project host", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      const branchesPromise = client.listBranches("/project-a/worktrees/feature-1");
      await tick();
      const req = h(0).getLastRequest()!;
      expect(req.type).toBe("list-branches");
      h(0).resolveRequest(req.requestId, { branches: [] });

      await branchesPromise;
    });
  });

  describe("restart recovery", () => {
    it("re-sends loadProject after host restart", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      // Simulate restart — host is already "ready" from simulateReady
      h(0).emit("restarted");

      await vi.waitFor(() => {
        const reqs = h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "load-project");
        expect(reqs).toHaveLength(2);
      });

      const reloadReq = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "load-project")[1];
      expect(reloadReq.rootPath).toBe(path.resolve("/project-a"));
    });

    it("forwards the selected forgeRemote on the post-restart load-project (#8456)", async () => {
      vi.mocked(projectStore.getProjectSettings).mockResolvedValue({
        runCommands: [],
        forgeRemote: "upstream",
      } as any);

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      h(0).emit("restarted");

      await vi.waitFor(() => {
        const reqs = h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "load-project");
        expect(reqs).toHaveLength(2);
      });

      const reloadReq = h(0)
        .getAllRequests()
        .filter((r: any) => r.type === "load-project")[1];
      expect(reloadReq.forgeRemote).toBe("upstream");

      vi.mocked(projectStore.getProjectSettings).mockResolvedValue({ runCommands: [] } as any);
    });
  });

  describe("manualRestartForWindow", () => {
    it("triggers reloadProjectAfterRestart via the emitted 'restarted' event", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;

      client.manualRestartForWindow(1);

      // The mock's manualRestart() emits "restarted"; the real
      // WorkspaceClient listener should enqueue a fresh load-project.
      await vi.waitFor(() => {
        const reqs = h(0)
          .getAllRequests()
          .filter((r: any) => r.type === "load-project");
        expect(reqs).toHaveLength(2);
      });
    });

    it("no-ops when the window has no associated project", () => {
      // No loadProject — window is not tracked.
      expect(() => client.manualRestartForWindow(999)).not.toThrow();
      expect(mockHosts).toHaveLength(0);
    });
  });

  describe("host-disconnected broadcast", () => {
    it("broadcasts WORKTREE_HOST_DISCONNECTED to affected views when host emits host-recovering", async () => {
      const wc = createMockWebContents();

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      wc.send.mockClear();
      h(0).emit("host-recovering", 1);

      expect(wc.send).toHaveBeenCalledWith("worktree:host-disconnected", { fatal: false });
    });

    it("does not broadcast host-recovering to views of other projects", async () => {
      const wcA = createMockWebContents();
      const wcB = createMockWebContents();

      const load1 = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load1;
      client.attachDirectPort(1, wcA as any);

      const load2 = client.loadProject("/project-b", 2);
      await readyAndResolveLoad(1);
      await load2;
      client.attachDirectPort(2, wcB as any);

      wcA.send.mockClear();
      wcB.send.mockClear();

      h(0).emit("host-recovering", 1);

      expect(wcA.send).toHaveBeenCalledWith("worktree:host-disconnected", { fatal: false });
      expect(wcB.send).not.toHaveBeenCalled();
    });

    it("broadcasts fatal: true on host-crash (max retries exhausted)", async () => {
      const wc = createMockWebContents();

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      wc.send.mockClear();
      h(0).emit("host-crash", 137);

      expect(wc.send).toHaveBeenCalledWith("worktree:host-disconnected", { fatal: true });
    });
  });

  describe("setActiveWorktree", () => {
    it("emits WORKTREE_ACTIVATED by default", async () => {
      const wc = createMockWebContents();

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      const setActivePromise = client.setActiveWorktree("wt-1", 1);
      await tick();
      const req = h(0).getLastRequest()!;
      h(0).resolveRequest(req.requestId);
      await setActivePromise;

      expect(wc.send).toHaveBeenCalledWith("worktree:activated", {
        worktreeId: "wt-1",
      });
    });

    it("does NOT emit WORKTREE_ACTIVATED when silent: true", async () => {
      const wc = createMockWebContents();

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      const setActivePromise = client.setActiveWorktree("wt-1", 1, { silent: true });
      await tick();
      const req = h(0).getLastRequest()!;
      h(0).resolveRequest(req.requestId);
      await setActivePromise;

      expect(wc.send).not.toHaveBeenCalled();
    });

    it("does NOT emit WORKTREE_ACTIVATED when all hosts reject", async () => {
      const wc = createMockWebContents();

      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoad(0);
      await load;
      client.attachDirectPort(1, wc as any);

      // Make sendWithResponse reject for set-active
      h(0).sendWithResponse.mockImplementationOnce(() => {
        return Promise.reject(new Error("Worktree not found"));
      });

      await client.setActiveWorktree("wt-nonexistent", 1);

      expect(wc.send).not.toHaveBeenCalled();
    });
  });

  describe("worktree path routing", () => {
    it("routes via worktreePathToProject reverse map for sibling worktrees", async () => {
      const load = client.loadProject("/repos/app", 1);
      await readyAndResolveLoad(0);
      await load;

      // Simulate worktree-update event that populates the reverse map
      h(0).emit("host-event", {
        type: "worktree-update",
        worktree: {
          id: "wt-feat",
          path: "/repos/app-worktrees/feature-1",
          name: "feature-1",
          branch: "feature-1",
        },
      });

      // Now resolve a path-based call to the sibling worktree
      const branchesPromise = client.listBranches("/repos/app-worktrees/feature-1");
      await tick();
      const req = h(0).getLastRequest()!;
      expect(req.type).toBe("list-branches");
      h(0).resolveRequest(req.requestId, { branches: [{ name: "feature-1" }] });

      const result = await branchesPromise;
      expect(result).toHaveLength(1);
    });

    it("does not route to wrong host when multiple projects exist", async () => {
      const load1 = client.loadProject("/repos/app-a", 1);
      await readyAndResolveLoad(0);
      await load1;

      const load2 = client.loadProject("/repos/app-b", 2);
      await readyAndResolveLoad(1);
      await load2;

      // Unknown path with multiple hosts should return undefined (not fall back)
      const result = await client.listBranches("/repos/unknown-project").catch(() => []);
      expect(result).toEqual([]);
    });
  });

  describe("warm cache LRU eviction", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Ready + resolve using fake timers. */
    async function readyAndResolveLoadFake(hostIndex: number): Promise<void> {
      h(hostIndex).simulateReady();
      await vi.advanceTimersByTimeAsync(0);
      const req = h(hostIndex).getLastRequest()!;
      h(hostIndex).resolveRequest(req.requestId);
      await vi.advanceTimersByTimeAsync(0);
    }

    it("grace period: host not disposed before 180s, disposed at 180s", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load;

      // Unregister the window — entry becomes dormant
      client.unregisterWindow(1);

      // Just before 180s — host should still be alive
      await vi.advanceTimersByTimeAsync(179_999);
      expect(h(0).dispose).not.toHaveBeenCalled();

      // At 180s — host should be disposed
      await vi.advanceTimersByTimeAsync(1);
      expect(h(0).dispose).toHaveBeenCalledTimes(1);
    });

    it("warm reuse: switch A→B→A within grace reuses host A", async () => {
      // Load A on window 1
      const loadA = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await loadA;

      // Switch to B — A becomes dormant
      const loadB = client.loadProject("/project-b", 1);
      await readyAndResolveLoadFake(1);
      await loadB;

      expect(mockHosts).toHaveLength(2);

      // Switch back to A within grace — should reuse, no new host
      const loadA2 = client.loadProject("/project-a", 1);
      await loadA2;

      expect(mockHosts).toHaveLength(2); // No 3rd host created
      expect(h(0).dispose).not.toHaveBeenCalled(); // A was not disposed
    });

    it("LRU cap: 4th dormant entry evicts the LRU", async () => {
      // Load 4 projects on separate windows, then release them in order
      for (let i = 0; i < 4; i++) {
        const load = client.loadProject(`/project-${i}`, i + 1);
        await readyAndResolveLoadFake(i);
        await load;
      }

      // Release windows in order: 1, 2, 3, 4 → projects 0, 1, 2, 3 become dormant
      client.unregisterWindow(1); // project-0 dormant (LRU)
      client.unregisterWindow(2); // project-1 dormant
      client.unregisterWindow(3); // project-2 dormant
      // At this point: 3 dormant entries (0, 1, 2) — at cap
      expect(h(0).dispose).not.toHaveBeenCalled();

      client.unregisterWindow(4); // project-3 dormant → 4 dormant, cap breached
      // project-0 should have been evicted (first dormant in Map order = LRU)
      expect(h(0).dispose).toHaveBeenCalledTimes(1);
      // Others should still be alive
      expect(h(1).dispose).not.toHaveBeenCalled();
      expect(h(2).dispose).not.toHaveBeenCalled();
      expect(h(3).dispose).not.toHaveBeenCalled();
    });

    it("LRU promotion: reactivated entry is not the eviction target", async () => {
      // Load A, B, C on separate windows
      for (let i = 0; i < 3; i++) {
        const load = client.loadProject(`/project-${String.fromCharCode(97 + i)}`, i + 1);
        await readyAndResolveLoadFake(i);
        await load;
      }

      // Make all dormant: A, B, C (in that order)
      client.unregisterWindow(1); // A dormant (LRU)
      client.unregisterWindow(2); // B dormant
      client.unregisterWindow(3); // C dormant

      // Reactivate A — promotes it to MRU
      const reloadA = client.loadProject("/project-a", 4);
      await reloadA;
      expect(h(0).dispose).not.toHaveBeenCalled();

      // Now release window 4 to make A dormant again (but it's MRU now)
      client.unregisterWindow(4);

      // Load D on window 5 → D is active, A/B/C are dormant → cap at 3, no eviction yet
      const loadD = client.loadProject("/project-d", 5);
      await readyAndResolveLoadFake(3);
      await loadD;

      // Release D → 4 dormant entries. B should be evicted (oldest dormant, not A)
      client.unregisterWindow(5);
      expect(h(0).dispose).not.toHaveBeenCalled(); // A was promoted, not LRU
      expect(h(1).dispose).toHaveBeenCalledTimes(1); // B is evicted (LRU)
      expect(h(2).dispose).not.toHaveBeenCalled();
      expect(h(3).dispose).not.toHaveBeenCalled();
    });

    it("active entries are never evicted regardless of cap", async () => {
      // Load 4 projects, all active (each on its own window)
      for (let i = 0; i < 4; i++) {
        const load = client.loadProject(`/project-${i}`, i + 1);
        await readyAndResolveLoadFake(i);
        await load;
      }

      // All 4 active — no evictions should happen
      expect(h(0).dispose).not.toHaveBeenCalled();
      expect(h(1).dispose).not.toHaveBeenCalled();
      expect(h(2).dispose).not.toHaveBeenCalled();
      expect(h(3).dispose).not.toHaveBeenCalled();

      // Make project-0 dormant — now 1 dormant + 3 active, under cap
      client.unregisterWindow(1);
      expect(h(0).dispose).not.toHaveBeenCalled();
    });

    describe("view-backed retention (#12519)", () => {
      const projectIdFor = (p: string) => `id-for-${path.resolve(p)}`;

      afterEach(() => {
        _resetScheduledRunAdmissionForTest();
        liveViewProjectIds.clear();
        getWebContentsForProject.mockReset();
        getWebContentsForProject.mockImplementation(liveViewsFor);
      });

      async function loadOn(projectPath: string, windowId: number, hostIndex: number) {
        const load = client.loadProject(projectPath, windowId);
        await readyAndResolveLoadFake(hostIndex);
        await load;
      }

      it("keeps a switched-away host past the grace while its view is cached, and reuses it", async () => {
        await loadOn("/project-a", 1, 0);
        liveViewProjectIds.add(projectIdFor("/project-a"));
        await loadOn("/project-b", 1, 1);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(h(0).dispose).not.toHaveBeenCalled();

        const kind = await client.loadProject("/project-a", 1);
        expect(kind).toBe("warm");
        expect(mockHosts).toHaveLength(2);
        expect(h(0).send).toHaveBeenLastCalledWith({ type: "foreground" });
      });

      it("reaps the host within one grace period of its last view going away", async () => {
        await loadOn("/project-a", 1, 0);
        liveViewProjectIds.add(projectIdFor("/project-a"));
        client.unregisterWindow(1);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(h(0).dispose).not.toHaveBeenCalled();

        liveViewProjectIds.delete(projectIdFor("/project-a"));
        await vi.advanceTimersByTimeAsync(180_000);
        expect(h(0).dispose).toHaveBeenCalledTimes(1);
        expect(h(0).dispose).toHaveBeenCalledWith("idle-grace");
      });

      it("still counts view-backed hosts against the warm cap", async () => {
        for (let i = 0; i < 4; i++) {
          await loadOn(`/project-${i}`, i + 1, i);
          liveViewProjectIds.add(projectIdFor(`/project-${i}`));
        }
        for (let i = 1; i <= 4; i++) client.unregisterWindow(i);

        expect(h(0).dispose).toHaveBeenCalledWith("warm-cap");
        expect(h(1).dispose).not.toHaveBeenCalled();
        expect(h(2).dispose).not.toHaveBeenCalled();
        expect(h(3).dispose).not.toHaveBeenCalled();
      });

      it("evicts a view-less dormant host before an older view-backed one at the cap", async () => {
        for (let i = 0; i < 4; i++) {
          await loadOn(`/project-${i}`, i + 1, i);
        }
        // project-0 is the LRU dormant host but its view is still cached;
        // project-1's view is gone, so it is the host the cap should take.
        liveViewProjectIds.add(projectIdFor("/project-0"));
        liveViewProjectIds.add(projectIdFor("/project-2"));
        liveViewProjectIds.add(projectIdFor("/project-3"));
        for (let i = 1; i <= 4; i++) client.unregisterWindow(i);

        expect(h(0).dispose).not.toHaveBeenCalled();
        expect(h(1).dispose).toHaveBeenCalledWith("warm-cap");
        expect(h(2).dispose).not.toHaveBeenCalled();
        expect(h(3).dispose).not.toHaveBeenCalled();
      });

      it("pauses a host whose last window closed", async () => {
        await loadOn("/project-a", 1, 0);
        h(0).send.mockClear();

        client.unregisterWindow(1);

        expect(h(0).send).toHaveBeenCalledWith({ type: "background" });
      });

      it("does not pause a host another window still holds", async () => {
        await loadOn("/project-a", 1, 0);
        await client.loadProject("/project-a", 2);
        h(0).send.mockClear();

        client.unregisterWindow(1);

        expect(h(0).send).not.toHaveBeenCalledWith({ type: "background" });
      });

      it("pauses a view-backed prewarm nobody attached to once it outlives the grace", async () => {
        client.prewarmProject("/project-a");
        await readyAndResolveLoadFake(0);
        liveViewProjectIds.add(projectIdFor("/project-a"));
        expect(h(0).send).not.toHaveBeenCalledWith({ type: "background" });

        await vi.advanceTimersByTimeAsync(180_000);

        expect(h(0).dispose).not.toHaveBeenCalled();
        expect(h(0).send).toHaveBeenCalledWith({ type: "background" });
      });

      it("reclaims every dormant host — view-backed included — and spares attached ones", async () => {
        await loadOn("/project-a", 1, 0);
        await loadOn("/project-b", 2, 1);
        await loadOn("/project-c", 3, 2);
        liveViewProjectIds.add(projectIdFor("/project-a"));
        client.unregisterWindow(1);
        client.unregisterWindow(2);

        const timersBefore = vi.getTimerCount();
        expect(client.reclaimDormantHosts()).toBe(2);
        expect(h(0).dispose).toHaveBeenCalledWith("memory-pressure");
        expect(h(1).dispose).toHaveBeenCalledWith("memory-pressure");
        expect(h(2).dispose).not.toHaveBeenCalled();
        // Both grace timers cancelled, not merely rendered harmless.
        expect(vi.getTimerCount()).toBe(timersBefore - 2);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(h(0).dispose).toHaveBeenCalledTimes(1);
        expect(h(1).dispose).toHaveBeenCalledTimes(1);
      });

      it("reclaims no host a scheduled launch is waiting in, however it would go (#16369)", async () => {
        for (let i = 0; i < 5; i++) await loadOn(`/project-${i}`, i + 1, i);
        const reservation = reserveScheduledLaunch({
          runId: "run-1",
          scheduleId: "schedule-1",
          projectId: projectIdFor("/project-0"),
          terminalId: "terminal-1",
          agentId: "claude",
          admit: () => {},
        });
        for (let i = 1; i <= 5; i++) client.unregisterWindow(i);

        // The warm cap goes for the next one along, though this is the oldest.
        expect(h(0).dispose).not.toHaveBeenCalled();
        expect(h(1).dispose).toHaveBeenCalledWith("warm-cap");

        client.reclaimDormantHosts();
        expect(h(0).dispose).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(h(0).dispose).not.toHaveBeenCalled();

        reservation.withdraw();
        reservation.finish();
        await vi.advanceTimersByTimeAsync(180_000);
        expect(h(0).dispose).toHaveBeenCalledWith("idle-grace");
      });

      it("holds the warm cap again within a grace period of a hold ending (#16369)", async () => {
        for (let i = 0; i < 5; i++) {
          await loadOn(`/project-${i}`, i + 1, i);
          liveViewProjectIds.add(projectIdFor(`/project-${i}`));
        }
        const reservation = reserveScheduledLaunch({
          runId: "run-1",
          scheduleId: "schedule-1",
          projectId: projectIdFor("/project-0"),
          terminalId: "terminal-1",
          agentId: "claude",
          admit: () => {},
        });
        for (let i = 1; i <= 5; i++) client.unregisterWindow(i);
        expect(h(0).dispose).not.toHaveBeenCalled();

        reservation.withdraw();
        reservation.finish();
        await vi.advanceTimersByTimeAsync(180_000);

        expect(h(0).dispose).toHaveBeenCalledWith("warm-cap");
      });

      it("a warm load does not re-attach a host reclaimed while it waited on readiness", async () => {
        client.prewarmProject("/project-a");
        const load = client.loadProject("/project-a", 1);

        // Still dormant while the load waits: the reclaim takes it.
        expect(client.reclaimDormantHosts()).toBe(1);
        await readyAndResolveLoadFake(0);

        // The load starts over on a fresh host instead of the disposed one.
        expect(mockHosts).toHaveLength(2);
        await readyAndResolveLoadFake(1);
        expect(await load).toBe("cold");
        expect(h(1).dispose).not.toHaveBeenCalled();

        const next = client.loadProject("/project-a", 2);
        expect(await next).toBe("warm");
        expect(mockHosts).toHaveLength(2);
      });

      it("pushes forge settings to every live host, dormant ones included", async () => {
        await loadOn("/project-a", 1, 0);
        liveViewProjectIds.add(projectIdFor("/project-a"));
        await loadOn("/project-b", 1, 1);
        h(0).send.mockClear();
        h(1).send.mockClear();

        await client.updateForgeSettingsForAllProjects();

        for (const host of [h(0), h(1)]) {
          expect(host.send).toHaveBeenCalledWith(
            expect.objectContaining({ type: "update-forge-settings" })
          );
        }
      });

      it("re-pauses a dormant host that restarted after a crash", async () => {
        await loadOn("/project-a", 1, 0);
        liveViewProjectIds.add(projectIdFor("/project-a"));
        await loadOn("/project-b", 1, 1);
        h(0).send.mockClear();

        h(0).emit("restarted");
        await vi.advanceTimersByTimeAsync(0);
        const req = h(0).getLastRequest()!;
        expect(req.type).toBe("load-project");
        h(0).resolveRequest(req.requestId);
        await vi.advanceTimersByTimeAsync(0);

        expect(h(0).send).toHaveBeenCalledWith({ type: "background" });
      });

      it("does not pause a restarted host a window still holds", async () => {
        await loadOn("/project-a", 1, 0);
        h(0).send.mockClear();

        h(0).emit("restarted");
        await vi.advanceTimersByTimeAsync(0);
        h(0).resolveRequest(h(0).getLastRequest()!.requestId);
        await vi.advanceTimersByTimeAsync(0);

        expect(h(0).send).not.toHaveBeenCalledWith({ type: "background" });
      });

      describe("app-wide focus and wake passes skip dormant hosts", () => {
        async function oneAttachedOneDormant(): Promise<void> {
          await loadOn("/project-a", 1, 0);
          liveViewProjectIds.add(projectIdFor("/project-a"));
          await loadOn("/project-b", 1, 1);
          h(0).send.mockClear();
          h(0).sendWithResponse.mockClear();
          h(1).send.mockClear();
          h(1).sendWithResponse.mockClear();
        }

        const requestTypes = (host: MockHost) =>
          host.sendWithResponse.mock.calls.map(([req]: any) => req.type);

        it("grants permissions only to attached hosts, but withdraws them everywhere", async () => {
          await oneAttachedOneDormant();

          const active = {
            statusAllowed: true,
            backgroundWorkAllowed: true,
            attenuated: false,
          };
          client.setWorkspacePowerPolicy(active);
          expect(h(0).send).not.toHaveBeenCalled();
          expect(h(1).send).toHaveBeenCalledWith({
            type: "set-workspace-power-policy",
            policy: active,
          });
          // The dormant host is not woken, but it still records the policy so a
          // restart comes back holding it rather than the permissive default.
          expect(h(0).setWorkspacePowerPolicy).toHaveBeenCalledWith(active, false);

          // Attenuation is not a grant: a host that keeps watching still has to
          // hear that it may stop fetching, dormant or not.
          const unwatched = {
            statusAllowed: true,
            backgroundWorkAllowed: false,
            attenuated: true,
          };
          client.setWorkspacePowerPolicy(unwatched);
          expect(h(0).send).toHaveBeenCalledWith({
            type: "set-workspace-power-policy",
            policy: unwatched,
          });
          expect(h(1).send).toHaveBeenCalledWith({
            type: "set-workspace-power-policy",
            policy: unwatched,
          });
        });

        it("refresh, refreshOnWake and refreshPullRequests reach only attached hosts", async () => {
          await oneAttachedOneDormant();

          void client.refresh();
          void client.refreshOnWake();
          void client.refreshPullRequests();
          await vi.advanceTimersByTimeAsync(0);

          expect(requestTypes(h(0))).toEqual([]);
          expect(requestTypes(h(1))).toEqual(
            expect.arrayContaining(["refresh", "refresh-on-wake", "refresh-prs"])
          );
        });
      });

      it("falls back to the plain grace when the residency read throws", async () => {
        await loadOn("/project-a", 1, 0);
        getWebContentsForProject.mockImplementation(() => {
          throw new Error("registry unavailable");
        });
        client.unregisterWindow(1);

        await vi.advanceTimersByTimeAsync(180_000);
        expect(h(0).dispose).toHaveBeenCalledWith("idle-grace");
      });
    });

    it("dispose clears pending grace timers — no delayed disposals fire", async () => {
      const load = client.loadProject("/project-a", 1);
      await readyAndResolveLoadFake(0);
      await load;

      // Make dormant — starts 180s timer
      client.unregisterWindow(1);
      expect(h(0).dispose).not.toHaveBeenCalled();

      // Dispose the client — should clear the timer and dispose immediately
      client.dispose();
      expect(h(0).dispose).toHaveBeenCalledTimes(1);

      // Advance past the grace period — dispose should NOT be called again
      await vi.advanceTimersByTimeAsync(200_000);
      expect(h(0).dispose).toHaveBeenCalledTimes(1);
    });
  });

  describe("removeMergedWorktree (#17321)", () => {
    const guard = {
      expectedBranch: "feature/x",
      expectedHead: "a".repeat(40),
      notAfter: Number.MAX_SAFE_INTEGER,
    };
    const removeRequests = (host: MockHost) =>
      host.getAllRequests().filter((request) => request.type === "remove-merged-worktree");

    async function start(
      confirm: () => Promise<boolean>,
      projectId = `id-for-${pathResolve("/project-a")}`
    ) {
      const pending = client.removeMergedWorktree("/project-a", projectId, "/wt/x", guard, confirm);
      await tick();
      return pending;
    }

    it("starts the host no window holds, confirms once it is ready, then sends the guard", async () => {
      const confirm = vi.fn(async () => true);
      const pending = start(confirm);
      await tick();
      expect(mockHosts).toHaveLength(1);
      expect(confirm).not.toHaveBeenCalled();

      await readyAndResolveLoad(0);
      await vi.waitFor(() => expect(removeRequests(h(0))).toHaveLength(1));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(removeRequests(h(0))[0]).toMatchObject({ worktreeId: "/wt/x", guard });

      h(0).resolveRequest(removeRequests(h(0))[0]!.requestId);
      expect(await pending).toEqual({ outcome: "removed" });
    });

    it("sends nothing when the last check says no", async () => {
      const pending = start(async () => false);
      await readyAndResolveLoad(0);
      expect(await pending).toEqual({ outcome: "declined" });
      expect(removeRequests(h(0))).toEqual([]);
    });

    it("never routes to a host serving another project id", async () => {
      const confirm = vi.fn(async () => true);
      const result = await start(confirm, "some-other-project");
      expect(result).toMatchObject({ outcome: "not-sent" });
      expect(confirm).not.toHaveBeenCalled();
    });

    it("tells the host's refusal apart from an answer that never came", async () => {
      const refused = start(async () => true);
      await readyAndResolveLoad(0);
      await vi.waitFor(() => expect(removeRequests(h(0))).toHaveLength(1));
      h(0).rejectRequest(removeRequests(h(0))[0]!.requestId, new Error("The worktree has changes"));
      expect(await refused).toEqual({ outcome: "refused", error: "The worktree has changes" });

      const lost = start(async () => true);
      await vi.waitFor(() => expect(removeRequests(h(0))).toHaveLength(2));
      h(0).rejectRequest(
        removeRequests(h(0))[1]!.requestId,
        new BrokerError("TIMEOUT", "timed out")
      );
      expect(await lost).toMatchObject({ outcome: "lost" });

      const partway = start(async () => true);
      await vi.waitFor(() => expect(removeRequests(h(0))).toHaveLength(3));
      h(0).rejectRequest(
        removeRequests(h(0))[2]!.requestId,
        Object.assign(new Error("fatal: could not remove"), { gitStarted: true })
      );
      expect(await partway).toMatchObject({ outcome: "lost" });
    });
  });
});
