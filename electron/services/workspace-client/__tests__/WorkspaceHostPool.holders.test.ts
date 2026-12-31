import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts = vi.hoisted(
  () =>
    [] as Array<{
      projectPath: string;
      dispose: ReturnType<typeof vi.fn>;
      onDispose: ReturnType<typeof vi.fn>;
      setStatusDownloadGate: ReturnType<typeof vi.fn>;
    }>
);
const gate = vi.hoisted(() => ({
  start: vi.fn((): (() => void) | null => null),
}));

vi.mock("electron", () => ({}));
vi.mock("../statusDownloadGate.js", () => ({
  gateGitStatusOnDownload: gate.start,
}));
vi.mock("../../WorkspaceHostProcess.js", () => ({
  WorkspaceHostProcess: class {
    projectPath: string;
    dispose = vi.fn();
    onDispose = vi.fn();
    setStatusDownloadGate = vi.fn();
    send = vi.fn();
    on = vi.fn();
    setLogLevelOverrides = vi.fn();
    relayFetchThrottle = vi.fn();
    flushWorkspacePowerPolicy = vi.fn();
    waitForReady = vi.fn(async () => undefined);
    generateRequestId = () => "req";
    sendWithResponse = vi.fn(async () => undefined);
    isReady = () => true;
    constructor(projectPath: string) {
      this.projectPath = projectPath;
      hosts.push(this);
    }
  },
}));
vi.mock("../../../store.js", () => ({ store: { get: vi.fn(() => undefined), set: vi.fn() } }));
vi.mock("../../../utils/logger.js", () => ({ isValidLogOverrideLevel: () => false }));
vi.mock("../../ProjectStore.js", () => ({
  projectStore: {
    getProjectSettings: vi.fn().mockResolvedValue(null),
    resolveProjectIdForPath: vi.fn((p: string) => `id-for-${p}`),
    getProjectById: vi.fn(() => null),
  },
}));

import { WorkspaceHostPool } from "../WorkspaceHostPool.js";

const GRACE_MS = 180_000;
const PROJECT = path.resolve("/srv/pagesugar");
const LOCAL_WINDOW = 1;
const REMOTE_VIEW = -9;

beforeEach(() => {
  vi.useFakeTimers();
  hosts.length = 0;
  gate.start.mockReset().mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("WorkspaceHostPool status download gate", () => {
  it("gates every way a host comes to exist, under its project's id", async () => {
    const pool = new WorkspaceHostPool({ config: {}, emit: vi.fn() });

    await pool.loadProject(PROJECT, LOCAL_WINDOW);
    pool.prewarmProject(path.resolve("/srv/other"));
    await pool.replaceHost(pool.entries.get(PROJECT)!, "unspecified");

    expect(gate.start.mock.calls.map(([root, id]: unknown[]) => [root, id])).toEqual([
      [PROJECT, `id-for-${PROJECT}`],
      [path.resolve("/srv/other"), `id-for-${path.resolve("/srv/other")}`],
      [PROJECT, `id-for-${PROJECT}`],
    ]);
  });

  it("points the gate at its own host and stops it with that host", async () => {
    const stop = vi.fn();
    gate.start.mockReturnValue(stop);
    const pool = new WorkspaceHostPool({ config: {}, emit: vi.fn() });
    await pool.loadProject(PROJECT, LOCAL_WINDOW);
    const host = hosts[0]!;

    const apply = (gate.start.mock.calls[0] as unknown[])[2] as (gate: string) => void;
    apply("held");
    expect(host.setStatusDownloadGate).toHaveBeenCalledWith("held");
    expect(host.onDispose).toHaveBeenCalledWith(stop);
  });

  it("has nothing to stop for a project it doesn't apply to", async () => {
    const pool = new WorkspaceHostPool({ config: {}, emit: vi.fn() });
    await pool.loadProject(PROJECT, LOCAL_WINDOW);

    expect(hosts[0]!.onDispose).not.toHaveBeenCalled();
    expect(hosts[0]!.setStatusDownloadGate).not.toHaveBeenCalled();
  });
});

describe("WorkspaceHostPool holders", () => {
  it("does not let a holder of a replaced host release the host that replaced it", async () => {
    const pool = new WorkspaceHostPool({ config: {}, emit: vi.fn() });
    await pool.loadProject(PROJECT, REMOTE_VIEW);
    await pool.loadProject(PROJECT, LOCAL_WINDOW);

    // The host goes away under both holders, and only the local window loads it again.
    pool.evictProjectForRelocation(PROJECT);
    await pool.loadProject(PROJECT, LOCAL_WINDOW);
    const replacement = pool.entries.get(PROJECT)!;
    expect(replacement.windowIds).toEqual(new Set([LOCAL_WINDOW]));

    pool.releaseWindow(REMOTE_VIEW);
    expect(replacement.refCount).toBe(1);

    await vi.advanceTimersByTimeAsync(GRACE_MS + 1);
    expect(replacement.host.dispose).not.toHaveBeenCalled();
    expect(pool.getHostForProject(PROJECT)).toBe(replacement.host);
  });

  it("evicts a backgrounded project's host without touching the window's current one (#17185)", async () => {
    const other = path.resolve("/srv/other");
    const relocated = path.resolve("/srv/pagesugar-moved");
    const pool = new WorkspaceHostPool({ config: {}, emit: vi.fn() });
    await pool.loadProject(PROJECT, LOCAL_WINDOW);
    await pool.loadProject(other, LOCAL_WINDOW);
    const backgrounded = pool.entries.get(PROJECT)!;
    const current = pool.entries.get(other)!;
    expect(backgrounded.refCount).toBe(0);

    pool.evictProjectForRelocation(PROJECT);

    expect(backgrounded.host.dispose).toHaveBeenCalled();
    expect(pool.getHostForProject(PROJECT)).toBeUndefined();
    expect(pool.getHostForWindow(LOCAL_WINDOW)).toBe(current.host);
    expect(current.windowIds).toEqual(new Set([LOCAL_WINDOW]));
    expect(current.host.dispose).not.toHaveBeenCalled();

    // Switching back loads the relocated root, and the window moves its hold there.
    await pool.loadProject(relocated, LOCAL_WINDOW);
    expect(pool.getHostForWindow(LOCAL_WINDOW)).toBe(pool.getHostForProject(relocated));
    expect(pool.isWindowAttached(LOCAL_WINDOW, relocated)).toBe(true);
    expect(current.refCount).toBe(0);
    expect(pool.getHostForProject(PROJECT)).toBeUndefined();
  });

  it("tells whether a window holds a project's current host", async () => {
    const pool = new WorkspaceHostPool({ config: {}, emit: vi.fn() });
    await pool.loadProject(PROJECT, REMOTE_VIEW);
    expect(pool.isWindowAttached(REMOTE_VIEW, PROJECT)).toBe(true);

    pool.evictProjectForRelocation(PROJECT);
    await pool.loadProject(PROJECT, LOCAL_WINDOW);
    // Still mapped to the project, but not a holder of the host now serving it.
    expect(pool.getHostForWindow(REMOTE_VIEW)).toBe(pool.getHostForProject(PROJECT));
    expect(pool.isWindowAttached(REMOTE_VIEW, PROJECT)).toBe(false);
    expect(pool.isWindowAttached(LOCAL_WINDOW, PROJECT)).toBe(true);
  });

  it("announces a freshly spawned host once it has loaded, and not a reused one", async () => {
    const emit = vi.fn();
    const pool = new WorkspaceHostPool({ config: {}, emit });
    await pool.loadProject(PROJECT, LOCAL_WINDOW);
    expect(emit).toHaveBeenCalledWith("host-spawned", {
      projectPath: PROJECT,
      host: pool.getHostForProject(PROJECT),
    });

    emit.mockClear();
    await pool.loadProject(PROJECT, REMOTE_VIEW);
    expect(emit).not.toHaveBeenCalledWith("host-spawned", expect.anything());
  });

  it("announces nothing for a prewarm whose host failed to load", async () => {
    const emit = vi.fn();
    const pool = new WorkspaceHostPool({ config: {}, emit });
    pool.prewarmProject(PROJECT);
    const host = hosts.at(-1) as unknown as { sendWithResponse: ReturnType<typeof vi.fn> };
    // The load-project round trip starts after readiness resolves.
    host.sendWithResponse.mockRejectedValueOnce(new Error("not a git repository"));
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).not.toHaveBeenCalledWith("host-spawned", expect.anything());
    expect(pool.getHostForProject(PROJECT)).toBeUndefined();
  });

  it("does not fail a load whose host came up when a spawn listener throws", async () => {
    const emit = vi.fn((event: string | symbol) => {
      if (event === "host-spawned") throw new Error("listener broke");
      return true;
    });
    const pool = new WorkspaceHostPool({ config: {}, emit });
    await expect(pool.loadProject(PROJECT, REMOTE_VIEW)).resolves.toBe("cold");
    expect(pool.isWindowAttached(REMOTE_VIEW, PROJECT)).toBe(true);
    expect(pool.getHostForWindow(REMOTE_VIEW)).toBe(pool.getHostForProject(PROJECT));
  });

  it("announces a prewarmed host once it has loaded", async () => {
    const emit = vi.fn();
    const pool = new WorkspaceHostPool({ config: {}, emit });
    pool.prewarmProject(PROJECT);
    expect(emit).not.toHaveBeenCalledWith("host-spawned", expect.anything());
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledWith("host-spawned", {
      projectPath: PROJECT,
      host: pool.getHostForProject(PROJECT),
    });
  });
});
