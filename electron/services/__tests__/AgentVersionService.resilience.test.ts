vi.mock("../../utils/windowsCliSpawn.js", () => ({
  cliSpawnTarget: (command: string, args: string[]) => {
    const target = { command, args, shell: false };
    return spawnTargetGate.wait ? spawnTargetGate.wait.then(() => target) : target;
  },
}));
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { stubProcessKillForFile } from "../../__tests__/helpers/processKillGuard.js";
import { EventEmitter } from "events";
import type { AgentId } from "../../../shared/types/agent.js";

// Holds spawn-target resolution open, as a Windows path on a dropped share would.
const spawnTargetGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }));

const registryMock = vi.hoisted(() => ({
  getEffectiveAgentIds: vi.fn(),
  getEffectiveAgentConfig: vi.fn(),
}));

// Hoisted spawn mock — vi.spyOn can't redefine ESM-namespace exports of
// `child_process`, so we substitute the whole module at hoist time. The
// installed-version probe spawns `<command> --version` and resolves on the
// child's `exit` event; tests drive a fake ChildProcess via the helpers below.
const { spawnMock, treeKillMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  treeKillMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: spawnMock,
}));

// The Windows tree kill; POSIX CI only reaches it with a faked platform.
vi.mock("../../utils/windowsTreeKill.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/windowsTreeKill.js")>()),
  killWindowsProcessTreeInBackground: treeKillMock,
}));

vi.mock("../../../shared/config/agentRegistry.js", () => registryMock);

import { AgentVersionService, launchReportedVersion } from "../AgentVersionService.js";
import type { CliAvailabilityService } from "../CliAvailabilityService.js";

// Build a minimal fake ChildProcess: stdout/stderr as EventEmitters (with the
// `destroy` the probe calls on settle) plus `exit`/`error` events and a pid.
function makeFakeChild(): EventEmitter & {
  pid: number;
  kill: Mock;
  unref: Mock;
  stdout: EventEmitter & { destroy: Mock };
  stderr: EventEmitter & { destroy: Mock };
} {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    kill: Mock;
    unref: Mock;
    stdout: EventEmitter & { destroy: Mock };
    stderr: EventEmitter & { destroy: Mock };
  };
  child.pid = 4242;
  child.kill = vi.fn();
  child.unref = vi.fn();
  const stdout = new EventEmitter() as EventEmitter & { destroy: Mock };
  stdout.destroy = vi.fn();
  const stderr = new EventEmitter() as EventEmitter & { destroy: Mock };
  stderr.destroy = vi.fn();
  child.stdout = stdout;
  child.stderr = stderr;
  return child;
}

// spawn returns a child that prints `output` to stdout and then exits cleanly,
// emitting `close` after `exit` (the normal CLI flow — `close` carries the full
// output, so the probe settles immediately without the post-exit grace).
function setSpawnSuccess(output: string): void {
  spawnMock.mockImplementation((() => {
    const child = makeFakeChild();
    // Emit after the probe has attached its listeners (the Promise executor
    // runs synchronously during `new Promise`, so a microtask suffices).
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from(output));
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
    return child;
  }) as never);
}

// spawn returns a child that fails with the given error (e.g. ENOENT/EACCES).
function setSpawnError(error: NodeJS.ErrnoException): void {
  spawnMock.mockImplementation((() => {
    const child = makeFakeChild();
    queueMicrotask(() => child.emit("error", error));
    return child;
  }) as never);
}

// The fake child's process group 4242 is made up, and a probe that outlives
// its child SIGKILLs it (#14418).
const killSpy = stubProcessKillForFile();

describe("AgentVersionService resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getCopies (#16409)", () => {
    /** Every agent launches the first path, as the last check found. */
    function createCopiesService(paths: string[], detail?: Record<string, unknown>) {
      const findCopies = vi.fn(async () => paths);
      const launching = detail ?? { state: "ready", resolvedPath: paths[0] ?? null, via: "which" };
      const getDetails = vi.fn(() => new Proxy({}, { get: () => launching }));
      return {
        service: new AgentVersionService({
          findCopies,
          getDetails,
        } as unknown as CliAvailabilityService),
        findCopies,
      };
    }

    /** Each path prints its own output; a path with no entry fails to start. */
    function setSpawnOutputs(outputs: Record<string, string>): void {
      spawnMock.mockImplementation(((command: string) => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          const output = outputs[command];
          if (output === undefined) {
            child.emit("error", Object.assign(new Error("gone"), { code: "ENOENT" }));
            return;
          }
          child.stdout.emit("data", Buffer.from(output));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child;
      }) as never);
    }

    beforeEach(() => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        command: "claude",
        version: { args: ["--version"] },
      });
    });

    it("asks each copy by its own path and marks the first as the launching one", async () => {
      const { service } = createCopiesService(["/a/claude", "/b/claude"]);
      setSpawnOutputs({
        "/a/claude": "1.0.0 (Claude Code)\n",
        "/b/claude": "2.0.0 (Claude Code)\n",
      });

      await expect(service.getCopies("claude")).resolves.toEqual([
        { path: "/a/claude", version: "1.0.0", launches: true },
        { path: "/b/claude", version: "2.0.0", launches: false },
      ]);
      expect(spawnMock.mock.calls.map((call) => call[0])).toEqual(["/a/claude", "/b/claude"]);
      expect(spawnMock.mock.calls[0]?.[1]).toEqual(["--version"]);
    });

    it("never runs the registry command, which PATH would resolve to one copy", async () => {
      const { service } = createCopiesService(["/a/claude"]);
      setSpawnOutputs({ "/a/claude": "1.0.0\n" });

      await service.getCopies("claude");

      expect(spawnMock.mock.calls.map((call) => call[0])).not.toContain("claude");
    });

    it("shows what a copy printed rather than coercing it into a version", async () => {
      const { service } = createCopiesService(["/a/claude"]);
      setSpawnOutputs({ "/a/claude": "\u001b[31mbuild 12\u001b[0m\nmore output\n" });

      await expect(service.getCopies("claude")).resolves.toEqual([
        { path: "/a/claude", version: "build 12", launches: true },
      ]);
    });

    it("caps and scrubs a printed line", async () => {
      const { service } = createCopiesService(["/a/claude", "/b/claude"]);
      setSpawnOutputs({
        "/a/claude": `${"x".repeat(200)}\n`,
        "/b/claude": "bad token ghp_abcdefghijklmnopqrstuvwxyz0123456789\n",
      });

      const [long, secret] = await service.getCopies("claude");
      expect(long?.version).toHaveLength(80);
      expect(secret?.version).not.toContain("abcdefghijklmnopqrstuvwxyz");
    });

    it("reports nothing for a copy that can't run, without losing the others", async () => {
      const { service } = createCopiesService(["/a/claude", "/gone/claude"]);
      setSpawnOutputs({ "/a/claude": "1.0.0\n" });

      await expect(service.getCopies("claude")).resolves.toEqual([
        { path: "/a/claude", version: "1.0.0", launches: true },
        { path: "/gone/claude", version: null, launches: false },
      ]);
    });

    it("runs nothing for an agent that declares no version command", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "plugin-agent",
        command: "plugin-agent",
      });
      const { service } = createCopiesService(["/a/plugin-agent"]);

      await expect(service.getCopies("plugin-agent")).resolves.toEqual([
        { path: "/a/plugin-agent", version: null, launches: true },
      ]);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("lists nothing for an agent the registry doesn't know", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue(undefined);
      const { service, findCopies } = createCopiesService(["/a/claude"]);

      await expect(service.getCopies("nope")).resolves.toEqual([]);
      expect(findCopies).not.toHaveBeenCalled();
    });

    it("re-reads every time, so an update shows without waiting out a cache", async () => {
      const { service } = createCopiesService(["/a/claude"]);
      setSpawnOutputs({ "/a/claude": "1.0.0\n" });
      await service.getCopies("claude");

      setSpawnOutputs({ "/a/claude": "1.1.0\n" });
      await expect(service.getCopies("claude")).resolves.toEqual([
        { path: "/a/claude", version: "1.1.0", launches: true },
      ]);
    });

    it("frees its slot when a copy never gets as far as spawning", async () => {
      const { service } = createCopiesService(["/hung-a/claude", "/hung-b/claude", "/a/claude"]);
      const realProbe = (
        service as unknown as { runVersionProbe: (path: string) => Promise<string> }
      ).runVersionProbe.bind(service);
      (
        service as unknown as { runVersionProbe: (path: string) => Promise<string> }
      ).runVersionProbe = (path) =>
        path.startsWith("/hung") ? new Promise(() => {}) : realProbe(path);
      setSpawnOutputs({ "/a/claude": "1.0.0\n" });

      vi.useFakeTimers();
      try {
        const copies = service.getCopies("claude");
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(copies).resolves.toEqual([
          { path: "/hung-a/claude", version: null, launches: true },
          { path: "/hung-b/claude", version: null, launches: false },
          { path: "/a/claude", version: "1.0.0", launches: false },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("doesn't spawn a probe that was given up on while working out how to start it", async () => {
      const { service } = createCopiesService(["/slow/claude"]);
      let finishResolving!: () => void;
      spawnTargetGate.wait = new Promise<void>((resolve) => {
        finishResolving = resolve;
      });
      setSpawnOutputs({ "/slow/claude": "1.0.0\n" });

      vi.useFakeTimers();
      try {
        const copies = service.getCopies("claude");
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(copies).resolves.toEqual([
          { path: "/slow/claude", version: null, launches: true },
        ]);

        finishResolving();
        await vi.advanceTimersByTimeAsync(0);
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        spawnTargetGate.wait = null;
        vi.useRealTimers();
      }
    });

    it("runs at most two probes at once, across agents", async () => {
      const paths = ["/a/claude", "/b/claude", "/c/claude", "/d/claude", "/e/claude"];
      const { service } = createCopiesService(paths);
      const children: Array<ReturnType<typeof makeFakeChild>> = [];
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        children.push(child);
        return child;
      }) as never);
      const flush = async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
      };

      const first = service.getCopies("claude");
      const second = service.getCopies("codex");
      await flush();
      expect(children).toHaveLength(2);

      let finished = 0;
      while (finished < paths.length * 2) {
        const child = children[finished]!;
        child.stdout.emit("data", Buffer.from("1.0.0\n"));
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
        finished++;
        await flush();
        expect(children.length - finished).toBeLessThanOrEqual(2);
      }

      await expect(first).resolves.toHaveLength(paths.length);
      await expect(second).resolves.toHaveLength(paths.length);
    });
  });

  function createService(checkAvailabilityImpl: () => Promise<Record<string, unknown>>) {
    const cliAvailabilityService = {
      checkAvailability: vi.fn(checkAvailabilityImpl),
      getSettledDetails: vi.fn(async () => null),
    } as unknown as CliAvailabilityService;

    return {
      service: new AgentVersionService(cliAvailabilityService),
      cliAvailabilityService,
    };
  }

  describe("getInstalledVersionForLaunch (#16815)", () => {
    beforeEach(() => {
      spawnMock.mockReset();
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "antigravity",
        command: "agy",
        version: { args: ["--version"], npmPackage: "@google/antigravity-cli" },
      });
    });

    it("asks the CLI alone, never the network for a latest release", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      setSpawnSuccess("agy 1.5.5\n");
      const { service } = createService(async () => ({ antigravity: "ready" }));

      await expect(service.getInstalledVersionForLaunch("antigravity" as AgentId)).resolves.toBe(
        "1.5.5"
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it("answers from a fresh cached reading, and past it when asked to refresh", async () => {
      setSpawnSuccess("agy 1.4.12\n");
      const { service } = createService(async () => ({ antigravity: "ready" }));
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
      await service.getVersion("antigravity" as AgentId);
      setSpawnSuccess("agy 1.5.5\n");
      spawnMock.mockClear();

      await expect(service.getInstalledVersionForLaunch("antigravity" as AgentId)).resolves.toBe(
        "1.4.12"
      );
      expect(spawnMock).not.toHaveBeenCalled();
      await expect(
        service.getInstalledVersionForLaunch("antigravity" as AgentId, true)
      ).resolves.toBe("1.5.5");
      vi.mocked(globalThis.fetch).mockRestore();
    });

    it("shares one CLI read between launches asking at once", async () => {
      setSpawnSuccess("agy 1.5.5\n");
      const { service } = createService(async () => ({ antigravity: "ready" }));

      const answers = await Promise.all([
        service.getInstalledVersionForLaunch("antigravity" as AgentId),
        service.getInstalledVersionForLaunch("antigravity" as AgentId),
      ]);

      expect(answers).toEqual(["1.5.5", "1.5.5"]);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      // A refresh never joins a read under way, which may predate an upgrade.
      await Promise.all([
        service.getInstalledVersionForLaunch("antigravity" as AgentId),
        service.getInstalledVersionForLaunch("antigravity" as AgentId, true),
      ]);
      expect(spawnMock).toHaveBeenCalledTimes(3);
    });

    it("answers null rather than throwing when the CLI can't be asked", async () => {
      setSpawnError(Object.assign(new Error("denied"), { code: "EACCES" }));
      const { service } = createService(async () => ({ antigravity: "ready" }));

      await expect(service.getInstalledVersionForLaunch("antigravity" as AgentId)).resolves.toBe(
        null
      );
    });
  });

  it("returns error info instead of throwing when availability check fails", async () => {
    (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
      id: "claude",
      name: "Claude",
      command: "claude",
      version: {
        args: ["--version"],
      },
    });

    const { service } = createService(async () => {
      throw new Error("availability crash");
    });

    await expect(service.getVersion("claude" as AgentId)).resolves.toEqual(
      expect.objectContaining({
        agentId: "claude",
        installedVersion: null,
        latestVersion: null,
        updateAvailable: false,
        error: expect.stringContaining("availability crash"),
      })
    );
  });

  // Regression: a never-settling installed-version probe stranded the assistant
  // launch FSM on "Checking version…" forever. The old `execFile` resolved on
  // `close` (all stdio EOF), so a daemon grandchild inheriting the stdout fd
  // kept the promise pending and the 10s `timeout` was ineffective (it signals
  // the already-exited foreground PID, never the grandchild). The probe now
  // resolves on `exit` and hard-reaps the tree on a deadline.
  it("does not parse diagnostic numbers as a version after a failed exit", async () => {
    registryMock.getEffectiveAgentConfig.mockReturnValue({
      id: "claude",
      name: "Claude",
      command: "claude",
      version: { args: ["--version"] },
    });
    spawnMock.mockImplementation(() => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("launch error 1.2.3"));
        child.emit("exit", 1, null);
        child.emit("close", 1, null);
      });
      return child;
    });
    const { service } = createService(async () => ({ claude: "ready" }));
    expect((await service.getVersion("claude" as AgentId)).installedVersion).toBeNull();
  });

  describe("installed-version probe hang resistance", () => {
    beforeEach(() => {
      spawnMock.mockReset();
    });

    it("settles via the post-exit grace timer when `close` never fires (grandchild holds the pipe)", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      // Foreground prints its version and exits, but a grandchild holds the
      // stdout pipe open so `close` never fires — only `exit` does. The probe
      // must still settle (via the short post-exit grace), never hang on `close`.
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("1.2.3\n"));
          child.emit("exit", 0, null);
          // Deliberately never emit `close` — the inherited pipe never EOFs.
        });
        return child;
      }) as never);

      vi.useFakeTimers();
      try {
        const { service } = createService(async () => ({ claude: "ready" }));
        const pending = service.getVersion("claude" as AgentId);
        // Advance past the grace window (EXIT_DRAIN_MS) but nowhere near the
        // 10s hard deadline — proving we settle off `exit`+grace, not the deadline.
        await vi.advanceTimersByTimeAsync(300);
        const result = await pending;
        expect(result.installedVersion).toBe("1.2.3");
        if (process.platform !== "win32") {
          expect(killSpy()).toHaveBeenCalledWith(-4242, "SIGKILL");
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("captures stdout delivered after `exit` but before `close` (no lost version)", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      // Node does not guarantee all stdout is delivered by `exit` — `data` can
      // arrive between `exit` and `close`. Settling on `close` (not `exit`) must
      // still capture the version line.
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.emit("exit", 0, null);
          child.stdout.emit("data", Buffer.from("9.9.9\n"));
          child.emit("close", 0, null);
        });
        return child;
      }) as never);

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);
      expect(result.installedVersion).toBe("9.9.9");
    });

    it("reaps the process tree and resolves with captured output past the deadline", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      // A genuinely hung foreground: prints its version but never exits.
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        queueMicrotask(() => child.stdout.emit("data", Buffer.from("4.5.6\n")));
        return child;
      }) as never);

      vi.useFakeTimers();
      try {
        const { service } = createService(async () => ({ claude: "ready" }));
        const pending = service.getVersion("claude" as AgentId);
        await vi.advanceTimersByTimeAsync(10000);
        const result = await pending;

        // The deadline force-resolves with what the CLI already printed rather
        // than leaving the launch FSM stuck on "Checking version…".
        expect(result.installedVersion).toBe("4.5.6");
        // The hung tree is reaped: POSIX SIGKILLs the whole process group
        // (negative pid) so a grandchild holding the pipe dies too; Windows has
        // no group here and runs the verified tree kill on the whole tree.
        if (process.platform === "win32") {
          expect(treeKillMock).toHaveBeenCalledWith(
            expect.objectContaining({ pid: 4242 }),
            "[AgentVersionService]",
            { timeoutMs: 3000 }
          );
        } else {
          expect(killSpy).toHaveBeenCalledWith(-4242, "SIGKILL");
        }
      } finally {
        vi.useRealTimers();
        killSpy.mockRestore();
      }
    });

    // Issue #10697: the exit-grace settle (the COMMON case — foreground exits,
    // grandchild keeps the pipe open) must reap the detached group. Before the
    // fix the grace timer settled via finish()→cleanup() and cleared the
    // deadline without ever calling killTree(), leaking the group every probe.
    it("reaps the process group on the exit-grace path when `close` never fires", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("1.2.3\n"));
          child.emit("exit", 0, null);
          // Never emit `close` — the grandchild holds the inherited pipe.
        });
        return child;
      }) as never);

      vi.useFakeTimers();
      try {
        const { service } = createService(async () => ({ claude: "ready" }));
        const pending = service.getVersion("claude" as AgentId);
        // Past EXIT_DRAIN_MS but nowhere near the 10s deadline — proving the reap
        // happens on the grace settle, not the hard-deadline backstop.
        await vi.advanceTimersByTimeAsync(300);
        const result = await pending;

        expect(result.installedVersion).toBe("1.2.3");
        if (process.platform === "win32") {
          expect(treeKillMock).toHaveBeenCalledWith(
            expect.objectContaining({ pid: 4242 }),
            "[AgentVersionService]",
            { timeoutMs: 3000 }
          );
        } else {
          expect(killSpy).toHaveBeenCalledWith(-4242, "SIGKILL");
        }
      } finally {
        vi.useRealTimers();
        killSpy.mockRestore();
      }
    });

    // The `close` settle is the one path where every fd-holder has already
    // exited, so reaping there is pure ESRCH noise — it must stay kill-free.
    it("does not reap the process group on the normal `close` settle path", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("1.2.3\n"));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child;
      }) as never);

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);

      expect(result.installedVersion).toBe("1.2.3");
      // No reap of any kind on the close path — not a group kill, not a direct
      // kill, not a tree kill — because every fd-holder has already exited.
      expect(killSpy).not.toHaveBeenCalled();
      expect(treeKillMock).not.toHaveBeenCalled();
      killSpy.mockRestore();
    });

    // The child is spawned `detached` but must be unref'd so an in-flight probe
    // can't pin main-process teardown during `app.quit()`.
    it("unref's the detached child after spawn", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      let spawnedChild: ReturnType<typeof makeFakeChild> | null = null;
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        spawnedChild = child;
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("1.0.0\n"));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child;
      }) as never);

      const { service } = createService(async () => ({ claude: "ready" }));
      await service.getVersion("claude" as AgentId);

      expect(spawnedChild!.unref).toHaveBeenCalled();
    });

    // Issue #10697 dedup race: a `refresh=true` call overwrites inFlightChecks,
    // so an earlier probe settling later must only evict its OWN promise. Without
    // the identity guard the older settle drops the refresh probe's entry and a
    // concurrent third caller misses dedup and spawns a redundant probe.
    it("keeps the refresh probe's in-flight entry when an earlier probe settles first", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      const children: ReturnType<typeof makeFakeChild>[] = [];
      // Hand back manually-driven children so we control settle ordering.
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        children.push(child);
        return child;
      }) as never);

      const { service } = createService(async () => ({ claude: "ready" }));

      const a = service.getVersion("claude" as AgentId, false);
      const b = service.getVersion("claude" as AgentId, true);

      // Both reach the spawn once availability resolves and allSettled schedules.
      await vi.waitFor(() => expect(children.length).toBe(2));

      // Settle A first → A's finally runs. The guard must NOT evict B's entry.
      children[0].stdout.emit("data", Buffer.from("1.0.0\n"));
      children[0].emit("exit", 0, null);
      children[0].emit("close", 0, null);
      await a;

      // A concurrent caller arrives; it must dedup onto B's surviving entry
      // rather than spawning a third probe.
      const c = service.getVersion("claude" as AgentId, false);

      children[1].stdout.emit("data", Buffer.from("2.0.0\n"));
      children[1].emit("exit", 0, null);
      children[1].emit("close", 0, null);
      await Promise.all([b, c]);

      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    // The Windows reap branch is dead code on POSIX CI, so force-exercise it by
    // faking `process.platform`.
    describe("on Windows", () => {
      let realPlatform: NodeJS.Platform;
      let killSpy: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
          id: "claude",
          name: "Claude",
          command: "claude",
          version: { args: ["--version"] },
        });
        realPlatform = process.platform;
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
        // Never settles: the probe must not wait on the kill, which runs on Main.
        treeKillMock.mockReturnValue(new Promise(() => {}));
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
        killSpy.mockRestore();
        Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      });

      it("tree-kills a hung root in the background at the deadline", async () => {
        spawnMock.mockImplementation((() => {
          const child = makeFakeChild();
          queueMicrotask(() => child.stdout.emit("data", Buffer.from("4.5.6\n")));
          return child;
        }) as never);

        const { service } = createService(async () => ({ claude: "ready" }));
        const pending = service.getVersion("claude" as AgentId);
        await vi.advanceTimersByTimeAsync(10000);
        const result = await pending;

        expect(result.installedVersion).toBe("4.5.6");
        // The root is alive and ours, so the helper may fall back to its PID —
        // the child itself goes along, so that is re-checked when the kill runs.
        expect(treeKillMock).toHaveBeenCalledWith(
          { pid: 4242, ownChild: expect.objectContaining({ pid: 4242 }) },
          "[AgentVersionService]",
          { timeoutMs: 3000 }
        );
        // Windows has no process group here — no SIGKILL fallback.
        expect(killSpy).not.toHaveBeenCalled();
      });

      it("never tree-kills an exited root's PID, which may already be reused", async () => {
        spawnMock.mockImplementation((() => {
          const child = makeFakeChild() as ReturnType<typeof makeFakeChild> & {
            exitCode: number | null;
          };
          queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from("1.2.3\n"));
            // Node sets exitCode before `exit`, and has released the handle.
            child.exitCode = 0;
            child.emit("exit", 0, null);
            // No `close` — a grandchild holds the pipe.
          });
          return child;
        }) as never);

        const { service } = createService(async () => ({ claude: "ready" }));
        const pending = service.getVersion("claude" as AgentId);
        await vi.advanceTimersByTimeAsync(300);
        const result = await pending;

        expect(result.installedVersion).toBe("1.2.3");
        expect(treeKillMock).not.toHaveBeenCalled();
        expect(killSpy).not.toHaveBeenCalled();
      });
    });

    // Regression guard for the cleanup ordering: cleanup() destroys the pipes,
    // which can surface a pending EIO/EBADF `error` on the next tick. The no-op
    // error sinks must outlive that destroy, so a stream error after settle
    // never escapes as an uncaughtException.
    it("survives a stdout `error` emitted after the probe has settled", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      let spawnedChild: ReturnType<typeof makeFakeChild> | null = null;
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        spawnedChild = child;
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("1.0.0\n"));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child;
      }) as never);

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);
      expect(result.installedVersion).toBe("1.0.0");

      // A late pipe error must have a live listener (else Node makes it fatal).
      expect(() => spawnedChild!.stdout.emit("error", new Error("EIO"))).not.toThrow();
      expect(spawnedChild!.stdout.listenerCount("error")).toBeGreaterThan(0);
    });
  });

  it("returns per-agent results even when one config lookup throws", async () => {
    (registryMock.getEffectiveAgentIds as Mock).mockReturnValue(["claude", "gemini"]);
    (registryMock.getEffectiveAgentConfig as Mock).mockImplementation((agentId: string) => {
      if (agentId === "gemini") {
        throw new Error("bad config payload");
      }

      return {
        id: "claude",
        name: "Claude",
        command: "claude",
      };
    });

    const { service } = createService(async () => ({
      claude: false,
      gemini: false,
    }));

    const results = await service.getVersions();

    expect(results).toHaveLength(2);
    expect(results).toContainEqual(
      expect.objectContaining({
        agentId: "claude",
        updateAvailable: false,
      })
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        agentId: "gemini",
        installedVersion: null,
        latestVersion: null,
        updateAvailable: false,
        error: expect.stringContaining("bad config payload"),
      })
    );
  });

  describe("env sandboxing and secret scrubbing (issue #6247)", () => {
    const originalEnv = process.env;

    afterEach(() => {
      process.env = originalEnv;
    });

    it("passes a sandboxed env to spawn (excludes ANTHROPIC_API_KEY, GITHUB_TOKEN)", async () => {
      process.env = {
        ...originalEnv,
        ANTHROPIC_API_KEY: "sk-ant-x",
        GITHUB_TOKEN: "ghp_x",
        PATH: process.env.PATH ?? "/usr/bin",
      } as NodeJS.ProcessEnv;

      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      setSpawnSuccess("1.0.0\n");

      const { service } = createService(async () => ({ claude: "ready" }));
      await service.getVersion("claude" as AgentId);

      const opts = spawnMock.mock.calls[0][2] as { env?: Record<string, string> };
      expect(opts.env).toBeDefined();
      expect(opts.env!.ANTHROPIC_API_KEY).toBeUndefined();
      expect(opts.env!.GITHUB_TOKEN).toBeUndefined();
      expect(opts.env!.PATH).toBeTruthy();
    });

    it("scrubs secrets from error.message before they flow into AgentVersionInfo.error", async () => {
      const leakingMessage = `spawn failed for ANTHROPIC_API_KEY=sk-ant-${"A".repeat(95)}`;

      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"] },
      });

      const err = new Error(leakingMessage) as NodeJS.ErrnoException;
      err.code = "EUNKNOWN";
      setSpawnError(err);

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);

      expect(result.error ?? "").not.toContain("sk-ant-");
      expect(result.error ?? "").toContain("[REDACTED]");
    });
  });

  describe("GitHub version feed", () => {
    beforeEach(() => {
      spawnMock.mockReset();
    });

    it("reads OpenCode's latest release from the active anomalyco/opencode repository", async () => {
      const { config } = await import("../../../shared/config/agents/opencode.js");
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue(config);

      // The archived repo still answers releases/latest with v0.0.55.
      const tags: Record<string, string> = {
        "https://api.github.com/repos/anomalyco/opencode/releases/latest": "v1.19.5",
        "https://api.github.com/repos/opencode-ai/opencode/releases/latest": "v0.0.55",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: RequestInfo | URL
      ) => {
        const tag = tags[String(input)];
        return tag
          ? { ok: true, status: 200, json: async () => ({ tag_name: tag }), headers: new Headers() }
          : { ok: false, status: 404, json: async () => ({}), headers: new Headers() };
      }) as typeof fetch);
      setSpawnSuccess("1.18.0\n");

      const { service } = createService(async () => ({ opencode: "ready" }));
      const result = await service.getVersion("opencode" as AgentId);

      expect(result.installedVersion).toBe("1.18.0");
      expect(result.latestVersion).toBe("1.19.5");
      expect(result.updateAvailable).toBe(true);
      const fetched = fetchSpy.mock.calls.map(([url]) => String(url));
      expect(fetched).toContain("https://api.github.com/repos/anomalyco/opencode/releases/latest");
      expect(fetched).not.toContain(
        "https://api.github.com/repos/opencode-ai/opencode/releases/latest"
      );
      fetchSpy.mockRestore();
    });
  });

  describe("PyPI version feed", () => {
    // execFile is used for the installed-version probe; default to a synthetic
    // success so getInstalledVersion returns a parseable value and the
    // assertion focuses on the latest-version branch.
    function setExecFileSuccess(): void {
      setSpawnSuccess("1.0.0\n");
    }

    beforeEach(() => {
      spawnMock.mockReset();
    });

    it("fetches the latest version from pypi.org/pypi/<pkg>/json", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "py-agent",
        name: "Py Agent",
        command: "py-agent",
        version: { args: ["--version"], pypiPackage: "py-agent-pkg" },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ info: { version: "1.2.3" } }),
        headers: new Headers(),
      } as Response);
      setExecFileSuccess();

      const { service } = createService(async () => ({ "py-agent": "ready" }));
      const result = await service.getVersion("py-agent" as AgentId);

      expect(result.latestVersion).toBe("1.2.3");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://pypi.org/pypi/py-agent-pkg/json",
        expect.objectContaining({
          headers: expect.objectContaining({ "User-Agent": "Daintree-Electron" }),
        })
      );
      fetchSpy.mockRestore();
    });

    it("returns null without erroring when PyPI returns 200 with missing version", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "py-agent",
        name: "Py Agent",
        command: "py-agent",
        version: { args: ["--version"], pypiPackage: "py-agent-pkg" },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ info: {} }),
        headers: new Headers(),
      } as Response);
      setExecFileSuccess();

      const { service } = createService(async () => ({ "py-agent": "ready" }));
      const result = await service.getVersion("py-agent" as AgentId);

      expect(result.latestVersion).toBeNull();
      expect(result.error).toBeUndefined();
      fetchSpy.mockRestore();
    });

    it("surfaces an error when PyPI returns 404", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "py-agent",
        name: "Py Agent",
        command: "py-agent",
        version: { args: ["--version"], pypiPackage: "missing-pkg" },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({}),
        headers: new Headers(),
      } as Response);
      setExecFileSuccess();

      const { service } = createService(async () => ({ "py-agent": "ready" }));
      const result = await service.getVersion("py-agent" as AgentId);

      expect(result.latestVersion).toBeNull();
      expect(result.error ?? "").toMatch(/PyPI/);
      fetchSpy.mockRestore();
    });
  });

  describe("npm version feed", () => {
    function setExecFileSuccess(): void {
      setSpawnSuccess("1.0.0\n");
    }

    beforeEach(() => {
      spawnMock.mockReset();
    });

    it("uses the abbreviated packument Accept header and User-Agent", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "npm-agent",
        name: "NPM Agent",
        command: "npm-agent",
        version: { args: ["--version"], npmPackage: "npm-agent-pkg" },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          "dist-tags": { latest: "2.0.0" },
          name: "npm-agent-pkg",
        }),
        headers: new Headers(),
      } as Response);
      setExecFileSuccess();

      const { service } = createService(async () => ({ "npm-agent": "ready" }));
      const result = await service.getVersion("npm-agent" as AgentId);

      expect(result.latestVersion).toBe("2.0.0");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://registry.npmjs.org/npm-agent-pkg",
        expect.objectContaining({
          headers: expect.objectContaining({
            Accept: "application/vnd.npm.install-v1+json",
            "User-Agent": "Daintree-Electron",
          }),
        })
      );
      fetchSpy.mockRestore();
    });
  });

  describe("parseVersion prerelease coercion", () => {
    it("preserves prerelease tags when coerce fallback is reached", () => {
      const { service } = createService(async () => ({}));

      // "2.0-beta" has no X.Y.Z pattern so it bypasses semver.clean() and
      // all three regex patterns, reaching the coerce fallback.
      expect(
        (service as unknown as { parseVersion(v: string): string | null }).parseVersion("2.0-beta")
      ).toBe("2.0.0-beta");
    });

    it("still returns null for unparseable strings", () => {
      const { service } = createService(async () => ({}));

      expect(
        (service as unknown as { parseVersion(v: string): string | null }).parseVersion(
          "not a version at all"
        )
      ).toBeNull();
    });
  });

  describe("isUpdateAvailable prerelease guard", () => {
    it("returns false when installed is stable and latest is a prerelease", () => {
      const { service } = createService(async () => ({}));

      expect(
        (
          service as unknown as { isUpdateAvailable(i: string | null, l: string | null): boolean }
        ).isUpdateAvailable("1.9.5", "2.0.0-beta.1")
      ).toBe(false);
    });

    it("returns true when both installed and latest are prereleases in the same channel", () => {
      const { service } = createService(async () => ({}));

      expect(
        (
          service as unknown as { isUpdateAvailable(i: string | null, l: string | null): boolean }
        ).isUpdateAvailable("2.0.0-beta.1", "2.0.0-beta.2")
      ).toBe(true);
    });

    it("returns true when installed is a prerelease and latest is stable", () => {
      const { service } = createService(async () => ({}));

      expect(
        (
          service as unknown as { isUpdateAvailable(i: string | null, l: string | null): boolean }
        ).isUpdateAvailable("2.0.0-beta.1", "2.0.0")
      ).toBe(true);
    });

    it("returns true for a normal stable-to-stable upgrade", () => {
      const { service } = createService(async () => ({}));

      expect(
        (
          service as unknown as { isUpdateAvailable(i: string | null, l: string | null): boolean }
        ).isUpdateAvailable("1.0.0", "2.0.0")
      ).toBe(true);
    });

    it("returns false for a normal stable-to-stable downgrade", () => {
      const { service } = createService(async () => ({}));

      expect(
        (
          service as unknown as { isUpdateAvailable(i: string | null, l: string | null): boolean }
        ).isUpdateAvailable("2.0.0", "1.0.0")
      ).toBe(false);
    });
  });

  it("checks a bounded number of agents at once, answering each in registry order", async () => {
    // Probes are released newest first, so results kept in completion order
    // would come back reversed.
    const agentIds = Array.from({ length: 10 }, (_, i) => `agent-${i}`);
    (registryMock.getEffectiveAgentIds as Mock).mockReturnValue(agentIds);
    (registryMock.getEffectiveAgentConfig as Mock).mockImplementation((agentId: string) => ({
      id: agentId,
      name: agentId,
      command: agentId,
      version: { args: ["--version"] },
    }));
    spawnMock.mockReset();
    let running = 0;
    let peak = 0;
    const pending: Array<() => void> = [];
    spawnMock.mockImplementation(((command: string) => {
      const child = makeFakeChild();
      running += 1;
      peak = Math.max(peak, running);
      pending.push(() => {
        running -= 1;
        child.stdout.emit("data", Buffer.from(`${command} 1.${command.slice(6)}.0\n`));
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    }) as never);

    const { service } = createService(async () =>
      Object.fromEntries(agentIds.map((id) => [id, "ready"]))
    );
    const results = service.getVersions();
    let answered = 0;
    while (answered < agentIds.length) {
      await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
      pending.pop()!();
      answered += 1;
    }

    const versions = await results;
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(agentIds.length);
    expect(spawnMock).toHaveBeenCalledTimes(agentIds.length);
    expect(versions.map((v) => [v.agentId, v.installedVersion])).toEqual(
      agentIds.map((id, i) => [id, `1.${i}.0`])
    );
  });

  it("reads the version of the exact copy asked for, past any cached reading", async () => {
    (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
      id: "codex",
      command: "codex",
      version: { args: ["--version"] },
    });
    spawnMock.mockReset();
    setSpawnSuccess("codex-cli 0.163.0\n");
    const { service } = createService(async () => ({ codex: "ready" }));

    await expect(service.readVersionAt("codex", "/opt/codex/bin/codex")).resolves.toBe("0.163.0");
    setSpawnSuccess("codex-cli 0.170.0\n");
    await expect(service.readVersionAt("codex", "/opt/codex/bin/codex")).resolves.toBe("0.170.0");
    expect(spawnMock.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ["/opt/codex/bin/codex", ["--version"]],
      ["/opt/codex/bin/codex", ["--version"]],
    ]);
  });

  describe("checkVersion parallelism", () => {
    function setExecFileSuccess(): void {
      setSpawnSuccess("1.9.5\n");
    }

    beforeEach(() => {
      spawnMock.mockReset();
    });

    it("returns both installed and latest when both probes succeed", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"], npmPackage: "claude-pkg" },
      });

      setExecFileSuccess();

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ "dist-tags": { latest: "2.0.0" } }),
        headers: new Headers(),
      } as Response);

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);

      expect(result.installedVersion).toBe("1.9.5");
      expect(result.latestVersion).toBe("2.0.0");
      expect(result.error).toBeUndefined();
      fetchSpy.mockRestore();
    });

    it("returns installed version and error when latest probe fails", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"], npmPackage: "claude-pkg" },
      });

      setExecFileSuccess();

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new Error("network down"));

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);

      expect(result.installedVersion).toBe("1.9.5");
      expect(result.latestVersion).toBeNull();
      expect(result.error).toContain("Failed to get latest version");
      expect(result.error).toContain("network down");
      fetchSpy.mockRestore();
    });

    it("returns latest version and error when installed probe fails", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"], npmPackage: "claude-pkg" },
      });

      const eaccesError = new Error("EACCES") as NodeJS.ErrnoException;
      eaccesError.code = "EACCES";
      setSpawnError(eaccesError);

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ "dist-tags": { latest: "2.0.0" } }),
        headers: new Headers(),
      } as Response);

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);

      expect(result.installedVersion).toBeNull();
      expect(result.latestVersion).toBe("2.0.0");
      expect(result.error).toContain("Failed to get installed version");
      fetchSpy.mockRestore();
    });

    it("joins both error messages when both probes fail", async () => {
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "claude",
        name: "Claude",
        command: "claude",
        version: { args: ["--version"], npmPackage: "claude-pkg" },
      });

      const etimedoutError = new Error("ETIMEDOUT") as NodeJS.ErrnoException;
      etimedoutError.code = "ETIMEDOUT";
      setSpawnError(etimedoutError);

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new Error("connect timeout"));

      const { service } = createService(async () => ({ claude: "ready" }));
      const result = await service.getVersion("claude" as AgentId);

      expect(result.installedVersion).toBeNull();
      expect(result.latestVersion).toBeNull();
      expect(result.error).toContain("Failed to get installed version");
      expect(result.error).toContain("Failed to get latest version");
      expect(result.error).toContain(";");
      fetchSpy.mockRestore();
    });
  });

  describe("chosen copy (#16399)", () => {
    const claudeConfig = {
      id: "claude",
      name: "Claude",
      command: "claude",
      version: { args: ["--version"] },
    };

    function createChosenService(detail: Record<string, unknown>) {
      const state = detail.state as string;
      return new AgentVersionService({
        checkAvailability: vi.fn(async () => ({ claude: state })),
        getSettledDetails: vi.fn(async () => ({ claude: detail })),
      } as unknown as CliAvailabilityService);
    }

    /** Each command prints its own version. */
    function setVersions(outputs: Record<string, string>): void {
      spawnMock.mockImplementation(((command: string) => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from(outputs[command] ?? ""));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child;
      }) as never);
    }

    beforeEach(() => {
      registryMock.getEffectiveAgentConfig.mockReturnValue(claudeConfig);
    });

    it("asks the chosen copy by its path, not the registry command PATH resolves", async () => {
      setVersions({ claude: "1.0.0\n", "/b/claude": "2.0.0\n" });
      const service = createChosenService({
        state: "ready",
        resolvedPath: "/b/claude",
        via: "chosen",
        chosenPath: "/b/claude",
      });

      await expect(service.getVersion("claude" as AgentId)).resolves.toMatchObject({
        installedVersion: "2.0.0",
      });
      expect(spawnMock.mock.calls.map((call) => call[0])).toEqual(["/b/claude"]);
    });

    // Blocked counts as installed, so only the chosen copy's own check keeps the
    // registry command, and the copy PATH finds, from answering for it.
    it("reports no version for a chosen copy that can't run, rather than another copy's", async () => {
      setVersions({ claude: "1.0.0\n" });
      const service = createChosenService({
        state: "blocked",
        resolvedPath: "/locked/claude",
        via: "chosen",
        chosenPath: "/locked/claude",
      });

      const info = await service.getVersion("claude" as AgentId);

      expect(info.installedVersion).toBeNull();
      expect(info.updateAvailable).toBe(false);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("keeps a version read before the choice changed out of the cache", async () => {
      let release!: () => void;
      spawnMock.mockImplementation((() => {
        const child = makeFakeChild();
        release = () => {
          child.stdout.emit("data", Buffer.from("1.0.0\n"));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        };
        return child;
      }) as never);
      const service = createChosenService({
        state: "ready",
        resolvedPath: "/a/claude",
        via: "which",
      });

      const before = service.getVersion("claude" as AgentId);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      service.invalidate("claude");
      release();
      // Whoever asked before the change still gets an answer.
      await expect(before).resolves.toMatchObject({ installedVersion: "1.0.0" });

      setVersions({ "/a/claude": "2.0.0\n" });
      await expect(service.getVersion("claude" as AgentId)).resolves.toMatchObject({
        installedVersion: "2.0.0",
      });
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it("asks the copy that launches with no choice made, which PATH may not reach (#18599)", async () => {
      setVersions({ "/home/me/.local/bin/claude": "2.0.0\n", claude: "1.0.0\n" });
      const service = createChosenService({
        state: "ready",
        resolvedPath: "/home/me/.local/bin/claude",
        via: "native",
      });
      await expect(service.getVersion("claude" as AgentId)).resolves.toMatchObject({
        installedVersion: "2.0.0",
      });
    });

    it("marks no copy as launching while the chosen one can't launch", async () => {
      setVersions({ "/a/claude": "1.0.0\n" });
      const service = new AgentVersionService({
        findCopies: vi.fn(async () => ["/a/claude"]),
        getDetails: vi.fn(() => ({
          claude: { state: "missing", resolvedPath: null, via: null, chosenPath: "/gone/claude" },
        })),
      } as unknown as CliAvailabilityService);

      await expect(service.getCopies("claude")).resolves.toEqual([
        { path: "/a/claude", version: "1.0.0", launches: false },
      ]);
    });
  });

  describe("readLaunchExecutableVersion (#18472)", () => {
    const BREW = "/opt/homebrew/bin/opencode";

    beforeEach(() => {
      spawnMock.mockReset();
      (registryMock.getEffectiveAgentConfig as Mock).mockReturnValue({
        id: "opencode",
        command: "opencode",
        version: { args: ["--version"] },
      });
    });

    function service() {
      return new AgentVersionService({
        checkAvailability: vi.fn(async () => ({})),
        getSettledDetails: vi.fn(async () => null),
      } as unknown as CliAvailabilityService);
    }

    it("asks the executable every time, from the launch's directory and PATH", async () => {
      const versions = service();
      setSpawnSuccess("1.19.4\n");
      await expect(
        versions.readLaunchExecutableVersion("opencode", BREW, {
          cwd: "/work",
          lookupEnv: { Path: "/pane/bin" },
        })
      ).resolves.toBe("1.19.4");
      const [command, args, options] = spawnMock.mock.calls[0]!;
      expect([command, args]).toEqual([BREW, ["--version"]]);
      expect(options.cwd).toBe("/work");
      expect(
        Object.entries(options.env as Record<string, string>).filter(
          ([key]) => key.toUpperCase() === "PATH"
        )
      ).toEqual([["Path", "/pane/bin"]]);

      setSpawnSuccess("2.5.1\n");
      await expect(versions.readLaunchExecutableVersion("opencode", BREW)).resolves.toBe("2.5.1");
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it("goes ahead without a version once its budget runs out, queue and resolution included", async () => {
      const versions = service();
      spawnTargetGate.wait = new Promise<void>(() => {});
      vi.useFakeTimers();
      try {
        const read = versions.readLaunchExecutableVersion("opencode", BREW);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(read).resolves.toBeNull();
      } finally {
        spawnTargetGate.wait = null;
        vi.useRealTimers();
      }
    });

    it("isn't held behind copy probes that occupy every slot", async () => {
      const versions = service();
      const realProbe = (
        versions as unknown as { runVersionProbe: (...args: unknown[]) => Promise<string> }
      ).runVersionProbe.bind(versions);
      (
        versions as unknown as { runVersionProbe: (...args: unknown[]) => Promise<string> }
      ).runVersionProbe = (path, ...rest) =>
        String(path).startsWith("/hung") ? new Promise(() => {}) : realProbe(path, ...rest);
      setSpawnSuccess("1.19.4\n");

      void versions.readVersionAt("opencode", "/hung/a");
      void versions.readVersionAt("opencode", "/hung/b");
      await expect(versions.readLaunchExecutableVersion("opencode", BREW)).resolves.toBe("1.19.4");
    });
  });

  describe("launchReportedVersion (#18472)", () => {
    it.each([
      ["a bare version", "2.5.1\n", "2.5.1"],
      ["a v-prefixed version", "v1.19.4\n", "1.19.4"],
      ["the program's name and version", "opencode v2.5.1\n", "2.5.1"],
      ["a prerelease", "OpenCode 2.0.0-beta.3\n", "2.0.0-beta.3"],
      ["a version beside a notice", "Update available: 2.5.1\n1.19.4\n", "1.19.4"],
      ["a version after a migration note", "Migrating from 1.19.4\nopencode v2.5.1\n", "2.5.1"],
      ["a version before another word's version", "2.5.1\nPrevious 1.19.4\n", "2.5.1"],
      ["another word's version alone", "Downloading 2.5.1\n", null],
      ["two versions on lines of their own", "1.19.4\n2.5.1\n", null],
      ["a lone number", "error 2\n", null],
      ["a partial version", "2.5\n", null],
      ["nothing", "", null],
    ])("reads %s", (_name, output, expected) => {
      expect(launchReportedVersion(output, "opencode")).toBe(expected);
    });
  });
});
