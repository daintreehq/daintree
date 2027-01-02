// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolvePlan = vi.hoisted(() => vi.fn());
const runUpdateCommand = vi.hoisted(() => vi.fn());
const reserve = vi.hoisted(() => vi.fn());
vi.mock("../agentUpdateMethod.js", () => ({
  resolveAgentUpdatePlan: resolvePlan,
}));
vi.mock("../AgentInstallService.js", () => ({
  runUpdateCommand,
  reserveAgentInstall: reserve,
}));
vi.mock("../../utils/logger.js", () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { AgentUpdateService, type AgentUpdateServiceDeps } from "../AgentUpdateService.js";
import {
  forgetAgentCliTerminal,
  isAgentLaunchHeld,
  noteAgentCliTerminal,
} from "../agentUpdateHold.js";
import { events } from "../events.js";

interface Terminal {
  id?: string;
  hasPty?: boolean;
  launchAgentId?: string;
  detectedAgentId?: string;
  agentState?: string;
}

function setup() {
  const world = {
    details: {
      claude: { state: "ready", resolvedPath: "/bin/claude" },
      codex: { state: "ready", resolvedPath: "/bin/codex" },
    } as Record<string, { state: string; resolvedPath: string }>,
    installed: { claude: "1.0.0", codex: "1.0.0" } as Record<string, string | null>,
    terminals: [] as Terminal[],
    degraded: false,
    shardsTotal: 1,
    settings: {
      autoCheck: true,
      checkFrequencyHours: 24,
      lastAutoCheck: null as number | null,
    },
  };
  const info = (agentId: string) => ({
    agentId,
    installedVersion: world.installed[agentId] ?? null,
    latestVersion: "2.0.0",
    updateAvailable: world.installed[agentId] !== "2.0.0",
    lastChecked: 1,
  });
  const versions = {
    getVersions: vi.fn(async () => Object.keys(world.details).map(info)),
    getVersion: vi.fn(async (agentId: string) => info(agentId)),
    readVersionAt: vi.fn(async (agentId: string) => world.installed[agentId] ?? null),
    invalidate: vi.fn(),
  };
  const onChanged = vi.fn();
  const saveLastAutoCheck = vi.fn();
  const deps = {
    getCli: () => ({
      getSettledDetails: async () => world.details,
      checkAvailability: vi.fn(),
      refresh: vi.fn(async () => ({})),
      getNativePaths: () => [],
    }),
    getVersions: () => versions,
    getPty: () => ({
      getAllTerminalsWithCompletenessAsync: async () => ({
        terminals: world.terminals,
        degraded: world.degraded,
        shardsTotal: world.shardsTotal,
        shardsFailed: 0,
      }),
    }),
    readSettings: () => world.settings,
    saveLastAutoCheck,
    onChanged,
  } as unknown as AgentUpdateServiceDeps;
  const service = new AgentUpdateService(deps);
  const row = async (agentId: string) =>
    (await service.list()).rows.find((candidate) => candidate.agentId === agentId)!;
  return { world, versions, onChanged, saveLastAutoCheck, service, row };
}

describe("AgentUpdateService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reserve.mockImplementation(() => () => {});
    resolvePlan.mockImplementation(async (config: { id: string }, path: string) => ({
      method: "npm",
      command: `update ${config.id} at ${path}`,
      run: { command: `update ${config.id}` },
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists each installed agent's versions once a check has run, and nothing before", async () => {
    const { service, row, versions } = setup();
    expect((await service.list()).rows).toEqual([]);
    expect(versions.getVersions).not.toHaveBeenCalled();

    await service.check();

    expect(await row("claude")).toMatchObject({
      installedVersion: "1.0.0",
      latestVersion: "2.0.0",
      updateAvailable: true,
      runnable: true,
      runningPanes: 0,
    });
  });

  it("updates the copy and reports the version it reads back", async () => {
    const { service, row, world, versions } = setup();
    await service.check();
    runUpdateCommand.mockImplementation(async () => {
      world.installed.claude = "1.5.0";
      return { exitCode: 0 };
    });

    const outcome = await service.run("claude", (await row("claude")).target!);

    expect(outcome).toEqual({ status: "updated", installedVersion: "1.5.0" });
    expect(runUpdateCommand).toHaveBeenCalledWith({ command: "update claude" }, expect.anything());
    expect(versions.readVersionAt).toHaveBeenCalledWith("claude", "/bin/claude");
    expect((await row("claude")).installedVersion).toBe("1.5.0");
    expect((await row("codex")).installedVersion).toBe("1.0.0");
  });

  it("says so when the command succeeded and the version didn't move", async () => {
    const { service, row } = setup();
    await service.check();
    runUpdateCommand.mockResolvedValue({ exitCode: 0 });
    expect((await service.run("claude", (await row("claude")).target!)).status).toBe("unchanged");
  });

  it("returns what a failed command printed", async () => {
    const { service, row } = setup();
    await service.check();
    runUpdateCommand.mockImplementation(async (_run, onOutput: (chunk: string) => void) => {
      onOutput("npm error EACCES\n");
      return { exitCode: 243 };
    });
    expect(await service.run("claude", (await row("claude")).target!)).toMatchObject({
      status: "failed",
      output: "npm error EACCES",
    });
    expect(isAgentLaunchHeld("claude")).toBe(false);
  });

  it.each<[string, Terminal, string]>([
    ["launched and not yet detected", { hasPty: true, launchAgentId: "claude" }, "in-use"],
    [
      "waiting before it was detected",
      { hasPty: true, launchAgentId: "claude", agentState: "waiting" },
      "in-use",
    ],
    [
      "waiting at its prompt",
      { hasPty: true, detectedAgentId: "claude", agentState: "waiting" },
      "in-use",
    ],
    ["started by hand in a shell", { hasPty: true, detectedAgentId: "claude" }, "in-use"],
    [
      "quit, leaving its shell",
      { hasPty: true, launchAgentId: "claude", agentState: "exited" },
      "updated",
    ],
    [
      "replaced by another agent",
      { hasPty: true, launchAgentId: "claude", detectedAgentId: "codex" },
      "updated",
    ],
    ["in a pane with no process", { hasPty: false, launchAgentId: "claude" }, "updated"],
  ])("for an agent %s", async (_what, terminal, status) => {
    const { service, row, world } = setup();
    await service.check();
    world.terminals = [terminal];
    runUpdateCommand.mockImplementation(async () => {
      world.installed.claude = "2.0.0";
      return { exitCode: 0 };
    });

    expect((await service.run("claude", (await row("claude")).target!)).status).toBe(status);
    expect(runUpdateCommand).toHaveBeenCalledTimes(status === "updated" ? 1 : 0);
  });

  it.each([
    ["a host didn't answer", { degraded: true }],
    ["no host is up", { shardsTotal: 0 }],
  ])("runs nothing when %s", async (_what, change) => {
    const { service, row, world } = setup();
    await service.check();
    const { target } = await row("claude");
    Object.assign(world, change);

    expect((await row("claude")).runningPanes).toBeNull();
    expect((await service.run("claude", target!)).status).toBe("in-use-unknown");
    expect(runUpdateCommand).not.toHaveBeenCalled();
  });

  it("refuses a target reviewed for a copy that no longer launches", async () => {
    const { service, row, world, versions } = setup();
    await service.check();
    const { target } = await row("claude");
    world.details.claude = { state: "ready", resolvedPath: "/other/claude" };
    // The old copy's version is never shown as the new one's.
    expect((await row("claude")).installedVersion).toBeNull();

    expect((await service.run("claude", target!)).status).toBe("changed");
    expect(runUpdateCommand).not.toHaveBeenCalled();
    // The refusal reads the copy that launches now.
    expect(versions.invalidate).toHaveBeenCalledWith("claude");
    expect((await row("claude")).installedVersion).toBe("1.0.0");
  });

  it("refuses a row another window's update got to first, and shows the new version", async () => {
    const { service, row, world } = setup();
    await service.check();
    const { target } = await row("claude");
    world.installed.claude = "2.0.0";

    expect((await service.run("claude", target!)).status).toBe("changed");
    expect(runUpdateCommand).not.toHaveBeenCalled();
    expect(await row("claude")).toMatchObject({
      installedVersion: "2.0.0",
      updateAvailable: false,
    });
  });

  it("keeps an update's version when a check that began before it ends after it", async () => {
    const { service, row, world, versions } = setup();
    await service.check();
    const { target } = await row("claude");
    const stale = await versions.getVersions();
    let answer!: (infos: typeof stale) => void;
    versions.getVersions.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const check = service.check();
    await vi.waitFor(() => expect(answer).toBeDefined());
    runUpdateCommand.mockImplementation(async () => {
      world.installed.claude = "2.0.0";
      return { exitCode: 0 };
    });
    await service.run("claude", target!);
    answer(stale);
    await check;
    expect((await row("claude")).updateAvailable).toBe(false);
  });

  it("reads a copy chosen while the first check is still running", async () => {
    const { service, row, world, versions } = setup();
    const stale = await versions.getVersions();
    let answer!: (infos: typeof stale) => void;
    versions.getVersions.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const check = service.check();
    await vi.waitFor(() => expect(answer).toBeDefined());
    world.details.claude = { state: "ready", resolvedPath: "/other/claude" };
    world.installed.claude = "1.5.0";
    await service.recheck("claude");
    answer(stale);
    await check;
    expect(await row("claude")).toMatchObject({
      path: "/other/claude",
      installedVersion: "1.5.0",
    });
  });

  it("counts a terminal opened to sign in to the agent", async () => {
    const { service, row, world } = setup();
    await service.check();
    world.terminals = [{ id: "sign-in", hasPty: true }];
    noteAgentCliTerminal("sign-in", "claude");
    try {
      expect((await service.run("claude", (await row("claude")).target!)).status).toBe("in-use");
    } finally {
      forgetAgentCliTerminal("sign-in");
    }
  });

  it("refuses launches before it counts the panes, and lets them go when it refuses", async () => {
    const { service, row, world } = setup();
    await service.check();
    const { target } = await row("claude");
    let heldAtCount: boolean | undefined;
    Object.defineProperty(world, "terminals", {
      get: () => {
        heldAtCount = isAgentLaunchHeld("claude");
        return [{ hasPty: true, launchAgentId: "claude" }];
      },
    });
    expect((await service.run("claude", target!)).status).toBe("in-use");
    expect(heldAtCount).toBe(true);
    expect(isAgentLaunchHeld("claude")).toBe(false);
  });

  it("never runs a command that is only to copy", async () => {
    resolvePlan.mockResolvedValue({
      method: "installer",
      command: "curl x | bash",
      run: null,
    });
    const { service, row } = setup();
    await service.check();
    expect((await service.run("claude", (await row("claude")).target!)).status).toBe("manual");
    expect(runUpdateCommand).not.toHaveBeenCalled();
  });

  it("holds launches only while the command runs, and runs one update at a time", async () => {
    const { service, row } = setup();
    await service.check();
    const claude = (await row("claude")).target!;
    const codex = (await row("codex")).target!;
    let finish!: (result: { exitCode: number }) => void;
    runUpdateCommand.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    runUpdateCommand.mockResolvedValueOnce({ exitCode: 0 });

    const first = service.run("claude", claude);
    const second = service.run("codex", codex);
    await vi.waitFor(() => expect(runUpdateCommand).toHaveBeenCalledTimes(1));

    expect(isAgentLaunchHeld("claude")).toBe(true);
    expect(isAgentLaunchHeld("codex")).toBe(false);
    expect((await row("codex")).updating).toBe(true);
    expect((await service.run("claude", claude)).status).toBe("busy");

    finish({ exitCode: 0 });
    await Promise.all([first, second]);
    expect(runUpdateCommand).toHaveBeenCalledTimes(2);
    expect(isAgentLaunchHeld("claude")).toBe(false);
  });

  it("carries on with the next update after one throws", async () => {
    const { service, row } = setup();
    await service.check();
    runUpdateCommand
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ exitCode: 0 });
    const first = service.run("claude", (await row("claude")).target!);
    const second = service.run("codex", (await row("codex")).target!);
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toMatchObject({ status: "unchanged" });
    expect(isAgentLaunchHeld("claude")).toBe(false);
  });

  it("stands aside while an install of the agent is running", async () => {
    const { service, row } = setup();
    await service.check();
    reserve.mockReturnValue(null);
    expect((await service.run("claude", (await row("claude")).target!)).status).toBe("busy");
    expect(runUpdateCommand).not.toHaveBeenCalled();
  });

  it("checks on its own only when that's on, and not again until due", async () => {
    vi.useFakeTimers();
    const { service, world, versions, saveLastAutoCheck } = setup();
    service.start();
    world.settings.autoCheck = false;
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(versions.getVersions).not.toHaveBeenCalled();

    world.settings.autoCheck = true;
    await vi.advanceTimersByTimeAsync(20 * 60 * 60_000);
    expect(versions.getVersions).toHaveBeenCalledTimes(1);
    expect(saveLastAutoCheck).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(versions.getVersions).toHaveBeenCalledTimes(2);

    service.dispose();
    await vi.advanceTimersByTimeAsync(72 * 60 * 60_000);
    expect(versions.getVersions).toHaveBeenCalledTimes(2);
  });

  it("makes its first check a minute after start, at the chosen interval after that", async () => {
    vi.useFakeTimers();
    const { service, world, versions } = setup();
    world.settings.checkFrequencyHours = 3;
    service.start();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(versions.getVersions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(versions.getVersions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(versions.getVersions).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  it("tells views when a pane running an outdated agent comes or goes", async () => {
    const { service, onChanged } = setup();
    service.start();
    await service.check();
    vi.useFakeTimers();
    onChanged.mockClear();

    const exited = {
      terminalId: "t1",
      agentType: "claude",
      timestamp: 1,
    } as never;
    events.emit("agent:exited", exited);
    events.emit("agent:exited", exited);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onChanged).toHaveBeenCalledTimes(1);

    service.dispose();
    events.emit("agent:exited", exited);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
