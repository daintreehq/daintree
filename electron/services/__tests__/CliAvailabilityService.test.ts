/**
 * Tests for CliAvailabilityService - CLI command availability checking at startup and on-demand.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { homedir } from "os";
import { join } from "path";
import { CliAvailabilityService, isFullyQualifiedPath } from "../CliAvailabilityService.js";
import {
  getAgentConfig,
  getAgentIds,
  getEffectiveAgentConfig,
} from "../../../shared/config/agentRegistry.js";
import { resolveAgentLaunchBaseCommandFor } from "../../../shared/utils/agentLaunchCommand.js";
import { execFile, execFileSync } from "child_process";
import { refreshPath } from "../../setup/environment.js";
import { broadcastToRenderer, hasBroadcastAudience } from "../../ipc/utils.js";
import { CHANNELS } from "../../ipc/channels.js";
import { acceptHostPush } from "../../remote/hybrid/eventsPush.js";
import type { CliAvailabilitySnapshot } from "../../../shared/types/ipc/system.js";
import { logBuffer } from "../LogBuffer.js";
import { getLogLevelOverrides, setLogLevelOverrides } from "../../utils/logger.js";
import { findAllOnPath } from "../../utils/findOnPath.js";
import { virtualWindowsFiles } from "../../utils/__tests__/helpers/virtualWindowsFs.js";
import { resetWindowsExecutableCache } from "../../utils/windowsExecutable.js";
import { isAgentLaunchable } from "../../../shared/utils/agentAvailability.js";

// Mock child_process. The service's subprocess probes (npm-global, WSL) run
// through async `execFile` — mock it or the probes will call `undefined(...)`
// and throw TypeErrors at runtime.
//
// `execFileSync` is the suite's PATH fixture: tests state what is on PATH
// through `mockedExecFileSync` implementations, keyed on the command at the
// tail of the args (`cmdOf`). On POSIX the service walks PATH in-process
// through `findAllOnPath` (no `which` subprocess), and `pathFixtureLookup`
// answers that from the fixture: a throw is "not on PATH", stdout lines are the
// matches, and empty stdout is a match at a synthetic location. Windows spawns
// no lookup either: it reads PATH's directories (the virtual Windows disk
// below). Every spawn (npm, wsl.exe, npx) gets an ENOENT callback by default,
// so unmocked tests see the probe as "binary not found" rather than hanging on
// an un-invoked callback.
//
// `execFile` has an overloaded signature: (file, args, callback) or
// (file, args, options, callback). `vi.hoisted` guarantees this runs before
// `vi.mock` factories despite the auto-hoisting that normally blocks
// reference to local bindings.
const { defaultExecFileImpl, pathFixtureLookup } = vi.hoisted(() => ({
  pathFixtureLookup: async (command: string): Promise<string[]> => {
    let out: string | Buffer;
    try {
      out = execFileSync("which", ["-a", command], {}) as string | Buffer;
    } catch {
      return [];
    }
    const lines = (typeof out === "string" ? out : out.toString("utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.length > 0 ? lines : [`/usr/local/bin/${command}`];
  },
  defaultExecFileImpl: (...args: unknown[]) => {
    const callback = args.find(
      (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
    );
    const err = Object.assign(new Error("not found"), { code: "ENOENT" });
    queueMicrotask(() => callback?.(err));
    return {} as never;
  },
}));

// Stands in for a lookup hung in the copy-listing slot: new tasks wait until aborted.
const copySlotHeld = vi.hoisted(() => ({ current: false }));

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
  execFile: vi.fn(defaultExecFileImpl),
}));

// What each path prints for `--version`, by path; absent is no output at all.
const versionReports = vi.hoisted(() => new Map<string, string | "hang">());
const versionProbeImpl = vi.hoisted(() => async (path: string): Promise<string> => {
  const report = versionReports.get(path);
  if (report === "hang") return new Promise<string>(() => {});
  return report ?? "";
});

vi.mock("../../utils/cliVersionProbe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/cliVersionProbe.js")>()),
  runCliVersionProbe: vi.fn(versionProbeImpl),
}));

vi.mock("../../utils/findOnPath.js", () => ({
  findAllOnPath: vi.fn(pathFixtureLookup),
}));

// Unlimited: a case that hangs a lookup must not hold the slot for the next case.
vi.mock("../../utils/probeLimiter.js", () => ({
  createProbeLimiter: () => ({
    withSlot: (task: () => Promise<unknown>, signal?: AbortSignal) => {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (!copySlotHeld.current) return task();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    queueDepth: () => 0,
  }),
}));

// Windows-path files for the PATH search and the npm shim lookup, which read the disk.
vi.mock("node:fs", async (importOriginal) =>
  (await import("../../utils/__tests__/helpers/virtualWindowsFs.js")).withVirtualWindowsFiles(
    await importOriginal()
  )
);

// Mock os.homedir() to return a stable Unix-style path. On Windows runners
// the real homedir is `C:\Users\<user>`, which (after join with `~/...`
// candidates from synthesisePypiProbePaths) yields backslashed strings that
// `expandPath()` rejects via its Windows-paths-on-Unix guard. Forcing a
// Unix-shaped homedir keeps the synthesised candidates probeable when
// `process.platform` is mocked to "darwin" for the bulk of the suite.
vi.mock("os", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, homedir: vi.fn(() => "/Users/test") };
});

vi.mock("../../setup/environment.js", () => ({
  refreshPath: vi.fn().mockResolvedValue(undefined),
  expandWindowsEnvVars: vi.fn((s: string) =>
    s.replace(/%([^%]+)%/g, (match, name: string) => process.env[name] ?? match)
  ),
}));

// Mock fs/promises for auth checks
vi.mock("fs/promises", () => ({
  access: vi.fn().mockRejectedValue(new Error("ENOENT")),
  readFile: vi.fn().mockRejectedValue(new Error("ENOENT")),
  stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
  realpath: vi.fn(async (path: string) => path),
  constants: { R_OK: 4, X_OK: 1 },
}));

// Mock the electron-store singleton so duplicate-detection persistence
// stays in-memory across the test run. Each test re-seeds via beforeEach.
const { storeBackingMap } = vi.hoisted(() => ({
  storeBackingMap: new Map<string, unknown>(),
}));
vi.mock("../../store.js", () => ({
  store: {
    get: vi.fn((key: string) => storeBackingMap.get(key)),
    set: vi.fn((key: string, value: unknown) => {
      storeBackingMap.set(key, value);
    }),
    delete: vi.fn((key: string) => {
      storeBackingMap.delete(key);
    }),
    has: vi.fn((key: string) => storeBackingMap.has(key)),
  },
}));

// Mock the IPC broadcast so duplicate-detection emits can be asserted
// without spinning up real BrowserWindows. The CHANNELS module is real
// (no mock) — the duplicate-emit code uses CHANNELS.NOTIFICATION_SHOW_TOAST.
vi.mock("../../ipc/utils.js", () => ({
  broadcastToRenderer: vi.fn(),
  hasBroadcastAudience: vi.fn(() => true),
}));

/**
 * Extract the command name from the PATH fixture's `["-a", cmd]` args; the
 * command always sits at the tail.
 */
const cmdOf = (args: unknown): string | undefined => {
  if (!Array.isArray(args) || args.length === 0) return undefined;
  return args[args.length - 1] as string;
};

describe("CliAvailabilityService", () => {
  let service: CliAvailabilityService;
  const mockedExecFileSync = vi.mocked(execFileSync);
  const mockedExecFile = vi.mocked(execFile);
  const mockedFindAllOnPath = vi.mocked(findAllOnPath);
  const savedEnv: Record<string, string | undefined> = {};
  // Default platform to darwin so Unix-style path/probe expectations don't
  // diverge on Windows CI. Individual tests that exercise Windows-specific
  // branches (the PATH search, `<prefix>\<cmd>.cmd` shims, WSL fallback, etc.)
  // override `process.platform` explicitly via `Object.defineProperty`.
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  // Auth env vars consulted by AgentAuthCheck.envVar across the built-in
  // registry. Clear them so local dev shells (which commonly have these set)
  // don't cause the "no auth file" assertions to flip to "ready". Derived from
  // the registry rather than hardcoded so the list can't drift as agents are
  // added — a missing key silently re-introduces the env leak on an
  // authenticated dev machine while CI (no keys set) stays green.
  const envKeysToClear = [
    ...new Set(
      getAgentIds().flatMap((id) => {
        const config = getAgentConfig(id);
        const envVar = config?.authCheck?.envVar;
        const envVars = !envVar ? [] : Array.isArray(envVar) ? envVar : [envVar];
        for (const check of config?.authCheck?.envChecks ?? []) envVars.push(check.envVar);
        // A relocated config root moves every probed path, so a developer's
        // own KIMI_CODE_HOME (and the like) must not leak in either.
        const homeVar =
          config?.account?.kind === "config-folder" ? config.account.envVar : undefined;
        return homeVar ? [...envVars, homeVar] : envVars;
      })
    ),
    // Not an auth env var: alters the probe PATH; cleared for the same isolation.
    "DAINTREE_CLI_PATH_PREPEND",
  ];

  beforeEach(async () => {
    // Isolate from any local env vars that would turn auth checks into "ready".
    for (const key of envKeysToClear) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }

    // Default to darwin — most assertions in this file expect Unix path/probe
    // semantics. Tests covering Windows behavior re-define platform explicitly.
    Object.defineProperty(process, "platform", { value: "darwin", writable: true });

    service = new CliAvailabilityService();
    // Reset the in-memory store between tests so duplicate-cli milestone
    // flags don't leak across cases.
    storeBackingMap.clear();
    vi.clearAllMocks();
    // Re-establish default "file not found" behavior for fs access. A prior
    // test may have set mockResolvedValue on the same vi.fn(), and
    // clearAllMocks() clears call history but NOT implementations.
    const fs = await import("fs/promises");
    vi.mocked(fs.access).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.readFile).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.stat).mockRejectedValue(new Error("ENOENT"));
    vi.mocked(fs.realpath).mockImplementation((async (path: string) => path) as never);
    // Default async execFile (npm-global / WSL probes) to "not found" —
    // clearAllMocks wipes mock impls, so we reapply the factory default after each clear.
    mockedExecFile.mockImplementation(defaultExecFileImpl as never);
    mockedFindAllOnPath.mockImplementation(pathFixtureLookup);
    // The Windows PATH search keeps directory listings for a few seconds. A
    // Windows case that leaves PATH alone searches the host's own PATH, which
    // on a Windows host names real directories (`C:\Program Files\nodejs`);
    // read against an empty virtual disk, they would answer the next case's
    // lookups as empty.
    resetWindowsExecutableCache();
  });

  // Windows cases point PATH at directories on the virtual disk.
  const originalPath = process.env.PATH;

  afterEach(() => {
    vi.restoreAllMocks();
    virtualWindowsFiles.clear();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    for (const key of envKeysToClear) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, "platform", originalPlatformDescriptor);
    }
  });

  describe("checkAvailability", () => {
    it("returns 'unauthenticated' when binary found but no auth file exists (decoupled from auth)", async () => {
      // Mock all CLIs as available (binary found)
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      const result = await service.checkAvailability();

      // Binary-on-PATH without auth is now `unauthenticated`, not `ready`.
      // The CLI is still launchable — auth discovery populates
      // `detail.authConfirmed` but the state signalled is distinct so
      // the UI can show a "Login required" nudge.
      // Agents Daintree probes auth for surface `unauthenticated` when no
      // credentials are found. Agents that own their auth (no `authCheck`)
      // stay `ready` — the CLI handles login itself.
      for (const [id, state] of Object.entries(result)) {
        if (!getAgentConfig(id)?.authCheck) continue;
        expect(state).toBe("unauthenticated");
      }

      const details = service.getDetails();
      expect(details).not.toBeNull();
      for (const [id, detail] of Object.entries(details!)) {
        if (!getAgentConfig(id)?.authCheck) continue;
        expect(detail?.state).toBe("unauthenticated");
        expect(detail?.authConfirmed).toBe(false);
      }

      // One PATH lookup per CLI. Fallback probes (native paths, npm-global,
      // WSL) only fire when the PATH probe returns missing — in this test every
      // agent succeeds on the first probe, so the count matches the registry
      // size exactly.
      expect(mockedExecFileSync).toHaveBeenCalledTimes(17);

      // The PATH probe is bounded, and on POSIX it never spawns a subprocess.
      expect(mockedFindAllOnPath).toHaveBeenCalledWith(
        "claude",
        expect.objectContaining({ timeoutMs: expect.any(Number) })
      );
      expect(mockedExecFile).not.toHaveBeenCalled();
    });

    it("returns 'ready' with authConfirmed=true when binary found and auth file exists", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Binary found
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));
      // Auth file found
      mockedAccess.mockResolvedValue(undefined);
      // Antigravity's sign-in leaves no file it can be seen by; ADC is its
      // one signal that needs nothing on disk.
      process.env.AGY_ADC_AUTH = "true";

      const result = await service.checkAvailability();

      for (const state of Object.values(result)) {
        expect(state).toBe("ready");
      }

      const details = service.getDetails();
      // `authConfirmed` is only populated for agents with an `authCheck`;
      // agents that own their auth leave it undefined.
      for (const [id, detail] of Object.entries(details!)) {
        if (!getAgentConfig(id)?.authCheck) continue;
        expect(detail?.authConfirmed).toBe(true);
      }
    });

    it("returns 'missing' when binary not found", async () => {
      // Mock all CLIs as not available
      mockedExecFileSync.mockImplementation(() => {
        throw new Error("Command not found");
      });

      const result = await service.checkAvailability();

      expect(result).toEqual({
        aider: "missing",
        claude: "missing",
        gemini: "missing",
        antigravity: "missing",
        codex: "missing",
        grok: "missing",
        opencode: "missing",
        cursor: "missing",
        kiro: "missing",
        copilot: "missing",
        goose: "missing",
        crush: "missing",
        qwen: "missing",
        interpreter: "missing",
        mistral: "missing",
        kimi: "missing",
        amp: "missing",
      });
    });

    it("returns mixed states for different agents", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Only claude binary found
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          return Buffer.from("/usr/local/bin/claude");
        }
        throw new Error("Command not found");
      });

      // Auth config files succeed; native-install bin probes (cursor-agent,
      // opencode) must fail — otherwise the native-path fallback would flip
      // them to "ready" and defeat the "only claude is available" premise.
      mockedAccess.mockImplementation(async (p) => {
        const pathStr = String(p);
        // Match `/bin/` (posix) and `\bin\` (Windows, when path.join runs on a
        // Windows runner with `process.platform` mocked to darwin and produces
        // backslashed candidates from `~/...` inputs).
        if (
          pathStr.includes("/bin/") ||
          pathStr.includes("\\bin\\") ||
          pathStr.includes("cursor-agent.app")
        ) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return undefined;
      });

      const result = await service.checkAvailability();

      expect(result.aider).toBe("missing");
      expect(result.claude).toBe("ready");
      expect(result.gemini).toBe("missing");
      expect(result.codex).toBe("missing");
      expect(result.opencode).toBe("missing");
      expect(result.cursor).toBe("missing");
      expect(result.kiro).toBe("missing");
      expect(result.goose).toBe("missing");
      expect(result.qwen).toBe("missing");
      expect(result.kimi).toBe("missing");
    });

    it("prefers DAINTREE_CLI_PATH_PREPEND over shell resolution", async () => {
      const { access, constants } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      process.env.DAINTREE_CLI_PATH_PREPEND = "/tmp/daintree-fake-bin";
      const expectedClaudePath = join("/tmp/daintree-fake-bin", "claude");

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          return Buffer.from("/usr/local/bin/claude");
        }
        throw new Error("Command not found");
      });
      mockedAccess.mockImplementation(async (p, mode) => {
        if (String(p) === expectedClaudePath && mode === constants.X_OK) {
          return;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();

      expect(result.claude).toBe("unauthenticated");
      expect(service.getDetails()?.claude?.resolvedPath).toBe(expectedClaudePath);
      expect(mockedExecFileSync).not.toHaveBeenCalledWith(
        "which",
        ["-a", "claude"],
        expect.any(Object)
      );
    });

    it("prefers Windows .cmd shims from DAINTREE_CLI_PATH_PREPEND over extensionless npm shims", async () => {
      const originalPlatform = process.platform;
      const { access, constants } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.DAINTREE_CLI_PATH_PREPEND = "/tmp/daintree-fake-bin";
      const expectedClaudePath = join("/tmp/daintree-fake-bin", "claude.cmd");
      // A competing install PATH would otherwise answer for claude.
      process.env.PATH = "C:\\npm\\prefix";
      virtualWindowsFiles.set({
        "C:\\npm\\prefix\\claude": "",
        "C:\\npm\\prefix\\claude.cmd": "",
      });

      mockedAccess.mockImplementation(async (p, mode) => {
        const pathStr = String(p);
        if (
          mode === constants.X_OK &&
          (pathStr === expectedClaudePath || pathStr === join("/tmp/daintree-fake-bin", "claude"))
        ) {
          return;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      try {
        const result = await service.checkAvailability();

        expect(result.claude).toBe("unauthenticated");
        expect(service.getDetails()?.claude?.resolvedPath).toBe(expectedClaudePath);

        // Without the prepend, the PATH install is what answers.
        delete process.env.DAINTREE_CLI_PATH_PREPEND;
        await service.refresh();
        expect(service.getDetails()?.claude?.resolvedPath).toBe("C:\\npm\\prefix\\claude.cmd");
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("walks PATH in-process on Linux, never spawning which", async () => {
      // Fedora containers and Arch's base set have no `which`; spawning it
      // reported every installed agent missing.
      const originalPlatform = process.platform;

      try {
        Object.defineProperty(process, "platform", {
          value: "linux",
          writable: true,
        });

        mockedExecFileSync.mockImplementation(() => Buffer.from(""));

        const result = await service.checkAvailability();

        expect(Object.values(result).every((state) => state !== "missing")).toBe(true);
        expect(mockedFindAllOnPath.mock.calls.map((call) => call[0]).sort()).toEqual(
          getAgentIds()
            .map((id) => getAgentConfig(id)?.command)
            .sort()
        );
        expect(mockedExecFile).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("reads PATH directories on Windows instead of spawning where", async () => {
      // `where` writes in the console code page, so a shim under a non-ASCII
      // profile directory came back mangled and failed the PATH check.
      const originalPlatform = process.platform;
      const shims = "C:\\Users\\山田\\scoop\\shims";
      process.env.PATH = shims;
      virtualWindowsFiles.set({ [`${shims}\\claude.cmd`]: "" });

      try {
        Object.defineProperty(process, "platform", {
          value: "win32",
          writable: true,
        });

        mockedExecFileSync.mockImplementation(() => Buffer.from(""));

        await service.checkAvailability();

        expect(service.getDetails()?.claude?.resolvedPath).toBe(`${shims}\\claude.cmd`);
        expect(mockedExecFileSync).not.toHaveBeenCalled();
        expect(mockedExecFile.mock.calls.some((c) => /where(\.exe)?$/i.test(String(c[0])))).toBe(
          false
        );
        expect(mockedFindAllOnPath).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("calls refreshPath on first check (cold start)", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      await service.checkAvailability();

      expect(refreshPath).toHaveBeenCalledOnce();
    });

    it("does not call refreshPath on subsequent checks (warm cache)", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      await service.checkAvailability();
      vi.mocked(refreshPath).mockClear();

      await service.refresh();
      vi.mocked(refreshPath).mockClear();

      await service.checkAvailability();
      expect(refreshPath).not.toHaveBeenCalled();
    });

    it("deduplicates refreshPath across concurrent cold-start calls", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      await Promise.all([
        service.checkAvailability(),
        service.checkAvailability(),
        service.checkAvailability(),
      ]);

      expect(refreshPath).toHaveBeenCalledOnce();
    });

    it("caches results after first check", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      const result1 = await service.checkAvailability();
      const result2 = service.getAvailability();

      expect(result1).toEqual(result2);
      expect(result2).not.toBeNull();
    });
  });

  describe("OpenCode auth check", () => {
    it("returns ready when OpenCode config file exists at XDG path", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Only opencode binary found
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "opencode") return Buffer.from("");
        throw new Error("not found");
      });

      // XDG-compliant config file exists
      const opencodeConfig = join(homedir(), ".config/opencode/opencode.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === opencodeConfig) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.opencode).toBe("ready");
    });

    it("returns ready when ANTHROPIC_API_KEY is set for OpenCode", async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";

      try {
        // Only opencode binary found, no config file
        mockedExecFileSync.mockImplementation((_file, args) => {
          if (cmdOf(args) === "opencode") return Buffer.from("");
          throw new Error("not found");
        });

        const result = await service.checkAvailability();
        expect(result.opencode).toBe("ready");
      } finally {
        if (origKey === undefined) {
          delete process.env.ANTHROPIC_API_KEY;
        } else {
          process.env.ANTHROPIC_API_KEY = origKey;
        }
      }
    });

    it("returns ready with authConfirmed=false when OpenCode binary found but no auth", async () => {
      // Only opencode binary found, no config file, no env vars
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "opencode") return Buffer.from("");
        throw new Error("not found");
      });

      const result = await service.checkAvailability();
      // Binary on PATH is sufficient for `ready`; the missing credential
      // surfaces as `authConfirmed: false` for onboarding UI.
      expect(result.opencode).toBe("unauthenticated");
      expect(service.getDetails()!.opencode?.authConfirmed).toBe(false);
    });

    it("env vars take precedence over config file for OpenCode", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      const origKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = "sk-precedence-test";

      try {
        // Only opencode binary found
        mockedExecFileSync.mockImplementation((_file, args) => {
          if (cmdOf(args) === "opencode") return Buffer.from("");
          throw new Error("not found");
        });

        const result = await service.checkAvailability();
        expect(result.opencode).toBe("ready");

        // Verify config file was never checked (env var short-circuited)
        const configChecked = mockedAccess.mock.calls.some((call) =>
          String(call[0]).includes("opencode")
        );
        expect(configChecked).toBe(false);
      } finally {
        if (origKey === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = origKey;
        }
      }
    });
  });

  describe("refresh", () => {
    it("calls refreshPath before re-checking", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      await service.refresh();

      expect(refreshPath).toHaveBeenCalled();
    });

    it("re-checks availability and updates cache", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));
      await service.checkAvailability();

      vi.clearAllMocks();

      // Only claude available now
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          return Buffer.from("/usr/local/bin/claude");
        }
        throw new Error("Command not found");
      });

      const refreshed = await service.refresh();

      expect(refreshed.claude).not.toBe("missing");
      expect(refreshed.gemini).toBe("missing");
      expect(refreshed.codex).toBe("missing");

      expect(service.getAvailability()).toEqual(refreshed);
      // One PATH lookup per registry entry, hit or miss: the in-process walk
      // has no flag a minimal `which` could reject, so a miss is never retried.
      expect(mockedExecFileSync).toHaveBeenCalledTimes(17);
    });
  });

  describe("parallel execution", () => {
    it("deduplicates concurrent checkAvailability calls", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      const [result1, result2, result3] = await Promise.all([
        service.checkAvailability(),
        service.checkAvailability(),
        service.checkAvailability(),
      ]);

      expect(result1).toEqual(result2);
      expect(result2).toEqual(result3);
      expect(mockedExecFileSync).toHaveBeenCalledTimes(17);
    });

    // #18466: one check, begun after both calls, answers both.
    it("concurrent refresh calls share one check that starts after them", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from(""));

      const [result1, result2] = await Promise.all([service.refresh(), service.refresh()]);

      expect(result1).toBe(result2);
      expect(mockedExecFileSync).toHaveBeenCalledTimes(17);
    });
  });

  describe("auth check paths (regression guards)", () => {
    it("does NOT probe the bogus Kiro paths (.kiro/credentials, .kiro/config.json)", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Only kiro-cli binary found; no auth files exist
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "kiro-cli") return Buffer.from("");
        throw new Error("not found");
      });
      mockedAccess.mockRejectedValue(new Error("ENOENT"));

      const result = await service.checkAvailability();

      // Binary on PATH + no credential detected → `unauthenticated`.
      expect(result.kiro).toBe("unauthenticated");
      expect(service.getDetails()!.kiro?.authConfirmed).toBe(false);

      const probedPaths = mockedAccess.mock.calls.map((call) => String(call[0]));
      // .kiro/credentials and .kiro/config.json are not real Kiro auth files
      // and must never be probed (regression guard for prior bogus paths).
      expect(probedPaths).not.toContain(join(homedir(), ".kiro/credentials"));
      expect(probedPaths).not.toContain(join(homedir(), ".kiro/config.json"));
    });

    it("reaches 'ready' for Kiro when AWS SSO token cache exists", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "kiro-cli") return Buffer.from("");
        throw new Error("not found");
      });

      const ssoTokenPath = join(homedir(), ".aws/sso/cache/kiro-auth-token.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === ssoTokenPath) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.kiro).toBe("ready");

      // Upper-bound guard: the only Kiro auth file probed must be the SSO
      // token cache. Catches any future reintroduction of extra Kiro paths.
      const kiroProbedPaths = mockedAccess.mock.calls
        .map((call) => String(call[0]))
        .filter((p) => p.includes(".kiro") || p.includes("kiro-auth-token"));
      expect(kiroProbedPaths).toEqual([ssoTokenPath]);
    });

    it("probes only .copilot/config.json for Copilot (NOT .config/gh/hosts.yml)", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Only copilot binary found
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "copilot") return Buffer.from("");
        throw new Error("not found");
      });

      const result = await service.checkAvailability();
      // Binary on PATH is launchable regardless of auth; keychain-auth users
      // still reach `ready` and see `authConfirmed: false` until the CLI
      // prompts them to sign in.
      expect(result.copilot).toBe("unauthenticated");
      expect(service.getDetails()!.copilot?.authConfirmed).toBe(false);

      const probedPaths = mockedAccess.mock.calls.map((call) => String(call[0]));
      expect(probedPaths).toContain(join(homedir(), ".copilot/config.json"));
      // gh/hosts.yml is populated by any `gh auth login`, not Copilot-specific,
      // so probing it produces false positives. Must not be in the probe list.
      expect(probedPaths).not.toContain(join(homedir(), ".config/gh/hosts.yml"));
    });

    it("reaches 'ready' for Copilot when .copilot/config.json exists", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "copilot") return Buffer.from("");
        throw new Error("not found");
      });

      const copilotConfig = join(homedir(), ".copilot/config.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === copilotConfig) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.copilot).toBe("ready");
    });

    it("confirms Amp auth from the documented secrets.json and stays unauthenticated without it", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "amp") return Buffer.from("");
        throw new Error("not found");
      });

      const secrets = join(homedir(), ".local/share/amp/secrets.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === secrets) return;
        throw new Error("ENOENT");
      });
      const present = await service.checkAvailability();
      expect(present.amp).toBe("ready");

      mockedAccess.mockRejectedValue(new Error("ENOENT"));
      const absent = await new CliAvailabilityService().checkAvailability();
      expect(absent.amp).toBe("unauthenticated");
    });
  });

  // agy 1.5.23 ignores GOOGLE_API_KEY, reads a key only from GEMINI_API_KEY
  // beside `"modelProvider": "gemini"` in its settings, and turns ADC on with
  // a Go bool in AGY_ADC_AUTH (#18332).
  describe("Antigravity auth discovery (#18332)", () => {
    const settingsPath = join(homedir(), ".gemini/antigravity-cli/settings.json");

    const agyOnly = () =>
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "agy") return Buffer.from("");
        throw new Error("not found");
      });

    const statOf = (isFile: boolean, size: number) => ({ isFile: () => isFile, size });

    // Without "utf8" the real readFile hands back a Buffer, so only a text
    // read sees the content.
    const withSettings = async (content: string, info = statOf(true, content.length)) => {
      const { readFile, stat } = await import("fs/promises");
      vi.mocked(stat).mockImplementation((async (path: unknown) => {
        if (String(path) === settingsPath) return info;
        throw new Error("ENOENT");
      }) as never);
      vi.mocked(readFile).mockImplementation((async (path: unknown, encoding: unknown) => {
        if (String(path) !== settingsPath) throw new Error("ENOENT");
        return encoding === "utf8" ? content : Buffer.from(content);
      }) as never);
      return vi.mocked(readFile);
    };

    const agyState = async () => {
      const result = await new CliAvailabilityService().checkAvailability();
      return result.antigravity;
    };

    it("reads no Gemini CLI file, nor the old .antigravity guess, as an agy sign-in", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      agyOnly();
      const geminiFiles = [".gemini/oauth_creds.json", ".gemini/google_accounts.json"].map((p) =>
        join(homedir(), p)
      );
      mockedAccess.mockImplementation(async (path) => {
        if (geminiFiles.includes(String(path))) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();

      expect(result.antigravity).toBe("unauthenticated");
      expect(service.getDetails()!.antigravity?.authConfirmed).toBe(false);
      const probedPaths = mockedAccess.mock.calls.map((call) => String(call[0]));
      expect(probedPaths).not.toContain(join(homedir(), ".antigravity/oauth_creds.json"));
      for (const file of geminiFiles) expect(probedPaths).not.toContain(file);
    });

    it("ignores GOOGLE_API_KEY, which agy never reads", async () => {
      agyOnly();
      await withSettings('{"modelProvider":"gemini"}');
      const prev = process.env.GOOGLE_API_KEY;
      process.env.GOOGLE_API_KEY = "test-key";
      try {
        expect(await agyState()).toBe("unauthenticated");
      } finally {
        if (prev === undefined) delete process.env.GOOGLE_API_KEY;
        else process.env.GOOGLE_API_KEY = prev;
      }
    });

    it.each([
      ["plain JSON", '{"modelProvider":"gemini"}'],
      ["a UTF-8 BOM", '\uFEFF{"modelProvider":"gemini"}'],
      ["other settings beside it", '{\n  "theme": "dark",\n  "modelProvider": "gemini"\n}\n'],
    ])("confirms GEMINI_API_KEY when the settings file names gemini (%s)", async (_l, content) => {
      agyOnly();
      await withSettings(content);
      process.env.GEMINI_API_KEY = "test-key";

      const result = await service.checkAvailability();

      expect(result.antigravity).toBe("ready");
      expect(service.getDetails()!.antigravity?.authConfirmed).toBe(true);
    });

    it.each([
      ["no modelProvider", '{"theme":"dark"}'],
      ["a different provider", '{"modelProvider":"vertex"}'],
      ["the wrong case", '{"modelProvider":"Gemini"}'],
      ["a comment, which agy rejects", '{\n  // key mode\n  "modelProvider": "gemini"\n}'],
      ["a trailing comma", '{"modelProvider":"gemini",}'],
      ["a nested key", '{"auth":{"modelProvider":"gemini"}}'],
      ["a top-level array", '[{"modelProvider":"gemini"}]'],
      ["an empty file", ""],
    ])("does not confirm GEMINI_API_KEY with %s", async (_l, content) => {
      agyOnly();
      await withSettings(content);
      process.env.GEMINI_API_KEY = "test-key";

      expect(await agyState()).toBe("unauthenticated");
    });

    it.each([
      ["a directory", statOf(false, 96)],
      ["a FIFO or other non-regular file", statOf(false, 0)],
      ["over the size cap", statOf(true, 256 * 1024 + 1)],
    ])("does not read a settings path that is %s", async (_l, info) => {
      agyOnly();
      const readFile = await withSettings('{"modelProvider":"gemini"}', info);
      process.env.GEMINI_API_KEY = "test-key";

      expect(await agyState()).toBe("unauthenticated");
      expect(readFile).not.toHaveBeenCalled();
    });

    it("confirms GEMINI_API_KEY even when AGY_ADC_AUTH is set to false", async () => {
      agyOnly();
      await withSettings('{"modelProvider":"gemini"}');
      process.env.AGY_ADC_AUTH = "false";
      process.env.GEMINI_API_KEY = "test-key";

      expect(await agyState()).toBe("ready");
    });

    it("confirms ADC without reading the settings file when both are set", async () => {
      agyOnly();
      const readFile = await withSettings('{"modelProvider":"gemini"}');
      process.env.AGY_ADC_AUTH = "true";
      process.env.GEMINI_API_KEY = "test-key";

      expect(await agyState()).toBe("ready");
      expect(readFile).not.toHaveBeenCalled();
    });

    it("settles a hung settings read at the auth budget, keeping the binary", async () => {
      logBuffer.clear();
      vi.useFakeTimers();
      try {
        agyOnly();
        const readFile = await withSettings('{"modelProvider":"gemini"}');
        let rejectRead: (err: Error) => void = () => {};
        readFile.mockImplementation(
          (() => new Promise((_resolve, reject) => (rejectRead = reject))) as never
        );
        process.env.GEMINI_API_KEY = "test-key";

        const pending = service.checkAvailability();
        await vi.advanceTimersByTimeAsync(3_500);
        const result = await pending;

        expect(readFile).toHaveBeenCalledTimes(1);
        expect(result.antigravity).toBe("unauthenticated");
        expect(service.getDetails()!.antigravity?.authConfirmed).toBe(false);
        expect(service.getDetails()!.antigravity?.resolvedPath).toBeTruthy();

        rejectRead(new Error("EIO"));
        await vi.advanceTimersByTimeAsync(0);
        const lateMisses = logBuffer
          .getFiltered({ sources: ["main:CliAvailabilityService"] })
          .filter(
            (e) => (e.context as { agentId?: unknown } | undefined)?.agentId === "antigravity"
          )
          .filter((e) => Array.isArray((e.context as { checkedPaths?: unknown }).checkedPaths));
        expect(lateMisses).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not confirm GEMINI_API_KEY when the settings file can't be read", async () => {
      agyOnly();
      process.env.GEMINI_API_KEY = "test-key";

      expect(await agyState()).toBe("unauthenticated");
    });

    it("reads the settings file only when GEMINI_API_KEY is set", async () => {
      agyOnly();
      const readFile = await withSettings('{"modelProvider":"gemini"}');

      expect(await agyState()).toBe("unauthenticated");
      expect(readFile).not.toHaveBeenCalled();
    });

    it.each(["true", "TRUE", "True", "1", "t", "T"])(
      "confirms ADC when AGY_ADC_AUTH is %s",
      async (value) => {
        agyOnly();
        process.env.AGY_ADC_AUTH = value;

        expect(await agyState()).toBe("ready");
      }
    );

    it.each(["yes", "false", "0", "on", " true", "tRuE"])(
      "does not confirm ADC when AGY_ADC_AUTH is %j",
      async (value) => {
        agyOnly();
        process.env.AGY_ADC_AUTH = value;

        expect(await agyState()).toBe("unauthenticated");
      }
    );
  });

  // Kimi Code keeps config and OAuth credentials under ~/.kimi-code/, which
  // KIMI_CODE_HOME relocates. The archived Python client used ~/.kimi/ and
  // read KIMI_API_KEY from the shell; the current client does neither.
  describe("Kimi Code auth discovery (#15566)", () => {
    const kimiOnPath = () =>
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "kimi") return Buffer.from("");
        throw new Error("not found");
      });

    const withEnv = async (key: string, value: string, run: () => Promise<void>) => {
      const prev = process.env[key];
      process.env[key] = value;
      try {
        await run();
      } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    };

    const kimiProbedPaths = (calls: unknown[][]) =>
      calls.map((call) => String(call[0])).filter((p) => /kimi/i.test(p));

    it("reaches 'ready' when the Kimi Code OAuth credential exists under ~/.kimi-code", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();

      const oauthCredential = join(homedir(), ".kimi-code", "credentials", "kimi-code.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === oauthCredential) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.kimi).toBe("ready");
      expect(service.getDetails()!.kimi?.authConfirmed).toBe(true);
    });

    it("reaches 'ready' when ~/.kimi-code/config.toml exists", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();

      const configToml = join(homedir(), ".kimi-code", "config.toml");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === configToml) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.kimi).toBe("ready");
    });

    it("probes KIMI_CODE_HOME instead of ~/.kimi-code when it is set", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();

      const customHome = join("/opt", "kimi-home");
      const relocatedCredential = join(customHome, "credentials", "kimi-code.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === relocatedCredential) return;
        throw new Error("ENOENT");
      });

      await withEnv("KIMI_CODE_HOME", customHome, async () => {
        const result = await service.checkAvailability();
        expect(result.kimi).toBe("ready");
      });

      const probed = kimiProbedPaths(mockedAccess.mock.calls);
      expect(probed).toContain(relocatedCredential);
      expect(probed.some((p) => p.startsWith(join(homedir(), ".kimi-code")))).toBe(false);
    });

    it("does not fall back to ~/.kimi-code when KIMI_CODE_HOME holds no credential", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();

      // A stale login under the default root is not where the CLI looks.
      const defaultCredential = join(homedir(), ".kimi-code", "credentials", "kimi-code.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === defaultCredential) return;
        throw new Error("ENOENT");
      });

      await withEnv("KIMI_CODE_HOME", join("/opt", "kimi-home"), async () => {
        const result = await service.checkAvailability();
        expect(result.kimi).toBe("unauthenticated");
      });

      const probed = kimiProbedPaths(mockedAccess.mock.calls);
      expect(probed.some((p) => p.startsWith(join(homedir(), ".kimi-code")))).toBe(false);
    });

    it.each([
      ["empty", ""],
      ["whitespace-only", "   "],
    ])("probes ~/.kimi-code when KIMI_CODE_HOME is %s", async (_label, value) => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();
      mockedAccess.mockRejectedValue(new Error("ENOENT"));

      await withEnv("KIMI_CODE_HOME", value, async () => {
        await service.checkAvailability();
      });

      expect(kimiProbedPaths(mockedAccess.mock.calls)).toEqual([
        join(homedir(), ".kimi-code", "credentials", "kimi-code.json"),
        join(homedir(), ".kimi-code", "config.toml"),
      ]);
    });

    it("leaves a relative KIMI_CODE_HOME unconfirmed instead of guessing its base", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();
      // Every path exists, so any probe at all would confirm auth.
      mockedAccess.mockResolvedValue(undefined);

      await withEnv("KIMI_CODE_HOME", join("relative", "kimi-home"), async () => {
        const result = await service.checkAvailability();
        expect(result.kimi).toBe("unauthenticated");
      });

      const authProbes = kimiProbedPaths(mockedAccess.mock.calls).filter(
        (p) => p.endsWith("config.toml") || p.endsWith("kimi-code.json")
      );
      expect(authProbes).toEqual([]);
    });

    it("does not treat a shell KIMI_API_KEY as authenticated", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();
      mockedAccess.mockRejectedValue(new Error("ENOENT"));

      await withEnv("KIMI_API_KEY", "sk-test", async () => {
        const result = await service.checkAvailability();
        expect(result.kimi).toBe("unauthenticated");
        expect(service.getDetails()!.kimi?.authConfirmed).toBe(false);
      });
    });

    it("never probes the archived Python client's ~/.kimi paths", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      kimiOnPath();
      mockedAccess.mockRejectedValue(new Error("ENOENT"));

      await service.checkAvailability();

      const probed = kimiProbedPaths(mockedAccess.mock.calls);
      expect(probed).toEqual([
        join(homedir(), ".kimi-code", "credentials", "kimi-code.json"),
        join(homedir(), ".kimi-code", "config.toml"),
      ]);
    });
  });

  // The current Rust product keeps its credentials under ~/.openinterpreter,
  // which INTERPRETER_HOME relocates. The Python package's profiles/default.yaml
  // is a different program's config.
  describe("Open Interpreter auth discovery (#15567)", () => {
    const interpreterOnPath = () =>
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "interpreter") return Buffer.from("");
        throw new Error("not found");
      });

    const withEnv = async (key: string, value: string, run: () => Promise<void>) => {
      const prev = process.env[key];
      process.env[key] = value;
      try {
        await run();
      } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    };

    const authProbes = (calls: unknown[][]) =>
      calls
        .map((call) => String(call[0]))
        .filter((p) => /openinterpreter|open-interpreter|Open Interpreter[\\/]profiles/i.test(p));

    it("reaches 'ready' when ~/.openinterpreter/auth.json exists", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      interpreterOnPath();

      const credential = join(homedir(), ".openinterpreter", "auth.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === credential) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.interpreter).toBe("ready");
      expect(service.getDetails()!.interpreter?.authConfirmed).toBe(true);
    });

    it("does not count the keyring backends' encrypted stores, which a logout leaves behind", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      interpreterOnPath();

      // A logout rewrites these as an empty encrypted map instead of deleting them.
      const secretsDir = join(homedir(), ".openinterpreter", "secrets");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path).startsWith(secretsDir)) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.interpreter).toBe("unauthenticated");
      expect(service.getDetails()!.interpreter?.authConfirmed).toBe(false);
    });

    it("probes INTERPRETER_HOME instead of ~/.openinterpreter when it is set", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      interpreterOnPath();

      const customHome = join("/opt", "oi-home");
      const relocated = join(customHome, "auth.json");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === relocated) return;
        throw new Error("ENOENT");
      });

      await withEnv("INTERPRETER_HOME", customHome, async () => {
        const result = await service.checkAvailability();
        expect(result.interpreter).toBe("ready");
      });

      const probed = mockedAccess.mock.calls.map((call) => String(call[0]));
      expect(probed).toContain(relocated);
      expect(probed.some((p) => p.startsWith(join(homedir(), ".openinterpreter")))).toBe(false);
    });

    it("does not read CODEX_HOME, which the Rust product ignores", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      interpreterOnPath();

      const codexHome = join("/opt", "codex-home");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path).startsWith(codexHome)) return;
        throw new Error("ENOENT");
      });

      await withEnv("CODEX_HOME", codexHome, async () => {
        const result = await service.checkAvailability();
        expect(result.interpreter).toBe("unauthenticated");
      });
    });

    it("no longer counts the Python package's profile as a sign-in", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      interpreterOnPath();
      // Every Python-era location exists; none is the Rust product's.
      mockedAccess.mockImplementation(async (path) => {
        if (/open-interpreter|Open Interpreter[\\/]profiles/i.test(String(path))) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.interpreter).toBe("unauthenticated");
      expect(authProbes(mockedAccess.mock.calls)).toEqual([
        join(homedir(), ".openinterpreter", "auth.json"),
      ]);
    });

    it.each(["OPENAI_API_KEY", "GEMINI_API_KEY"])(
      "reaches 'ready' from a %s in the environment",
      async (key) => {
        const { access } = await import("fs/promises");
        const mockedAccess = vi.mocked(access);
        interpreterOnPath();
        mockedAccess.mockRejectedValue(new Error("ENOENT"));

        await withEnv(key, "sk-test", async () => {
          const result = await service.checkAvailability();
          expect(result.interpreter).toBe("ready");
        });
      }
    );

    it("does not treat GOOGLE_API_KEY as a provider key", async () => {
      // The provider catalog reads GEMINI_API_KEY for Gemini, not GOOGLE_API_KEY.
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      interpreterOnPath();
      mockedAccess.mockRejectedValue(new Error("ENOENT"));

      await withEnv("GOOGLE_API_KEY", "test-key", async () => {
        const result = await service.checkAvailability();
        expect(result.interpreter).toBe("unauthenticated");
      });
    });

    it("finds the standalone install in ~/.local/bin when it is off PATH", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      mockedExecFileSync.mockImplementation(() => {
        throw new Error("not found");
      });

      const installed = join(homedir(), ".local", "bin", "interpreter");
      mockedAccess.mockImplementation(async (path) => {
        if (String(path) === installed) return;
        throw new Error("ENOENT");
      });

      const result = await service.checkAvailability();
      expect(result.interpreter).not.toBe("missing");
      expect(service.getDetails()!.interpreter?.via).toBe("native");
      expect(service.getDetails()!.interpreter?.resolvedPath).toBe(installed);
    });
  });

  // The legacy Python package installs the same `interpreter` command, often at
  // the standalone installer's own path, and rejects the standalone launch flags.
  describe("Open Interpreter's legacy Python CLI under the same command (#18467)", () => {
    const nativeCopy = join(homedir(), ".local", "bin", "interpreter");
    const legacyReport =
      "UserWarning: pkg_resources is deprecated as an API.\nOpen Interpreter 0.4.3 Developer Preview\n";
    const incompatible = () => getAgentConfig("interpreter")!.version!.incompatible!;

    async function arrange(options: { onPath?: string[]; files?: string[] }): Promise<void> {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "interpreter" && options.onPath) {
          return Buffer.from(`${options.onPath.join("\n")}\n`);
        }
        throw new Error("not found");
      });
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(async (path) => {
        if (options.files?.includes(String(path))) return;
        throw new Error("ENOENT");
      });
    }

    beforeEach(async () => {
      versionReports.clear();
      const { runCliVersionProbe } = await import("../../utils/cliVersionProbe.js");
      vi.mocked(runCliVersionProbe).mockImplementation(versionProbeImpl);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the legacy shim at the standalone path from launching, and says why", async () => {
      await arrange({ files: [nativeCopy] });
      versionReports.set(nativeCopy, legacyReport);

      const result = await service.checkAvailability();
      const detail = service.getDetails()!.interpreter!;

      expect(result.interpreter).toBe("installed");
      expect(isAgentLaunchable(result.interpreter)).toBe(false);
      expect(detail).toMatchObject({
        state: "installed",
        resolvedPath: nativeCopy,
        via: "native",
        incompatibleVersion: "0.4.3",
        message: incompatible().message,
      });
    });

    it.each([
      ["a plain version line", "interpreter 0.0.71\n"],
      ["the product name at a standalone version", "Open Interpreter 0.0.71\n"],
    ])("launches the standalone binary reporting %s, signed out", async (_label, report) => {
      await arrange({ files: [nativeCopy] });
      versionReports.set(nativeCopy, report);

      const result = await service.checkAvailability();

      expect(result.interpreter).toBe("unauthenticated");
      expect(isAgentLaunchable(result.interpreter)).toBe(true);
      expect(service.getDetails()!.interpreter?.incompatibleVersion).toBeUndefined();
    });

    it("leaves a signed-in standalone binary ready", async () => {
      const credential = join(homedir(), ".openinterpreter", "auth.json");
      await arrange({ files: [nativeCopy, credential] });
      versionReports.set(nativeCopy, "interpreter 0.0.71\n");

      await expect(service.checkAvailability()).resolves.toMatchObject({ interpreter: "ready" });
    });

    it.each([
      ["no output", undefined],
      ["its own banner", "oi-wrapper 2.4.0\n"],
      ["a usage line", "usage: interpreter [options]\n"],
      ["the name with no version", "Open Interpreter\n"],
    ])("launches an unknown wrapper that prints %s", async (_label, report) => {
      await arrange({ onPath: ["/opt/wrappers/interpreter"] });
      if (report !== undefined) versionReports.set("/opt/wrappers/interpreter", report);

      const result = await service.checkAvailability();

      expect(result.interpreter).toBe("unauthenticated");
    });

    it("launches when the copy never answers, once the version check gives up", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await arrange({ files: [nativeCopy] });
      versionReports.set(nativeCopy, "hang");

      let settled = false;
      const checked = service.checkAvailability().finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);

      await expect(checked).resolves.toMatchObject({ interpreter: "unauthenticated" });
      const { runCliVersionProbe } = await import("../../utils/cliVersionProbe.js");
      // The probe is told to stop rather than left to its own deadline.
      expect(vi.mocked(runCliVersionProbe).mock.calls[0]![2].abandoned?.aborted).toBe(true);
      // Within the batch budget, so the verdict is this check's and not a carried one.
      expect(service.getDetails()!.interpreter?.message).toBeUndefined();
    });

    it("gives up in time for the batch to publish when the lookup used most of it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      // A PATH lookup that takes 6.5s leaves 3.5s, and the identity check stops 250ms short of it.
      mockedFindAllOnPath.mockImplementation(
        (command: string) =>
          new Promise<string[]>((resolve) =>
            setTimeout(() => resolve(command === "interpreter" ? [nativeCopy] : []), 6_500)
          )
      );
      versionReports.set(nativeCopy, "hang");

      const checked = service.checkAvailability();
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(checked).resolves.toMatchObject({ interpreter: "unauthenticated" });
      expect(service.getDetails()!.interpreter?.message).toBeUndefined();
    });

    it("asks only the chosen executable, which launches though the legacy shim is on PATH", async () => {
      const chosen = "/opt/oi/bin/interpreter";
      await arrange({ onPath: [nativeCopy], files: [chosen] });
      versionReports.set(nativeCopy, legacyReport);
      versionReports.set(chosen, "interpreter 0.0.71\n");
      service.setChosenCopy("interpreter", chosen);

      const result = await service.checkAvailability();
      const { runCliVersionProbe } = await import("../../utils/cliVersionProbe.js");

      expect(result.interpreter).toBe("unauthenticated");
      expect(service.getDetails()!.interpreter).toMatchObject({
        resolvedPath: chosen,
        chosenPath: chosen,
      });
      expect(vi.mocked(runCliVersionProbe).mock.calls.map((call) => call[0])).toEqual([chosen]);
    });

    it("keeps a chosen legacy executable from launching, still naming the choice", async () => {
      const chosen = "/opt/legacy/bin/interpreter";
      await arrange({ files: [chosen] });
      versionReports.set(chosen, legacyReport);
      service.setChosenCopy("interpreter", chosen);

      const result = await service.checkAvailability();

      expect(result.interpreter).toBe("installed");
      expect(service.getDetails()!.interpreter).toMatchObject({
        chosenPath: chosen,
        incompatibleVersion: "0.4.3",
      });
    });

    it("lists the legacy copy and the others, so another can be chosen", async () => {
      await arrange({ onPath: ["/usr/local/bin/interpreter"], files: [nativeCopy] });
      versionReports.set("/usr/local/bin/interpreter", legacyReport);
      versionReports.set(nativeCopy, "interpreter 0.0.71\n");
      await service.checkAvailability();

      await expect(
        service.findCopies("interpreter", getAgentConfig("interpreter")!)
      ).resolves.toEqual(["/usr/local/bin/interpreter", nativeCopy]);
    });

    it("asks an unchanged file again after ten minutes, keeping the earlier answer when the new one says nothing", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const fs = await import("fs/promises");
      vi.mocked(fs.stat).mockImplementation((async () => ({
        dev: 1,
        ino: 2,
        size: 3,
        mtimeMs: 4,
      })) as never);
      await arrange({ files: [nativeCopy] });
      versionReports.set(nativeCopy, legacyReport);
      const { runCliVersionProbe } = await import("../../utils/cliVersionProbe.js");

      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "installed" });
      vi.setSystemTime(Date.now() + 9 * 60_000);
      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "installed" });
      expect(vi.mocked(runCliVersionProbe)).toHaveBeenCalledTimes(1);

      // A wrapper whose own file stays put: past the limit it is asked again, and a
      // probe that prints nothing doesn't undo what the same file said before.
      vi.setSystemTime(Date.now() + 2 * 60_000);
      versionReports.delete(nativeCopy);
      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "installed" });
      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "installed" });
      expect(vi.mocked(runCliVersionProbe)).toHaveBeenCalledTimes(3);

      versionReports.set(nativeCopy, "interpreter 0.0.71\n");
      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "unauthenticated" });
      expect(vi.mocked(runCliVersionProbe)).toHaveBeenCalledTimes(4);
    });

    it("asks an unchanged file once, and again after something replaces it at the same path", async () => {
      const fs = await import("fs/promises");
      let mtimeMs = 1;
      vi.mocked(fs.stat).mockImplementation((async () => ({
        dev: 1,
        ino: 2,
        size: 3,
        mtimeMs,
      })) as never);
      await arrange({ files: [nativeCopy] });
      versionReports.set(nativeCopy, legacyReport);
      const { runCliVersionProbe } = await import("../../utils/cliVersionProbe.js");

      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "installed" });
      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "installed" });
      expect(vi.mocked(runCliVersionProbe)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runCliVersionProbe).mock.calls[0]!.slice(0, 2)).toEqual([
        nativeCopy,
        ["--version"],
      ]);

      mtimeMs = 2;
      versionReports.set(nativeCopy, "interpreter 0.0.71\n");
      await expect(service.refresh()).resolves.toMatchObject({ interpreter: "unauthenticated" });
      expect(vi.mocked(runCliVersionProbe)).toHaveBeenCalledTimes(2);
    });
  });

  describe("isFullyQualifiedPath (#15566)", () => {
    it.each([
      ["/opt/kimi", true],
      ["relative/kimi", false],
      ["./kimi", false],
    ])("POSIX: %s -> %s", (p, expected) => {
      expect(isFullyQualifiedPath(p, "darwin")).toBe(expected);
    });

    it.each([
      ["C:\\Users\\me\\kimi", true],
      ["d:/kimi", true],
      ["\\\\server\\share\\kimi", true],
      // Resolved against whichever drive is current.
      ["\\kimi", false],
      ["/kimi", false],
      // Resolved against the current directory on drive C.
      ["C:kimi", false],
      ["kimi", false],
    ])("Windows: %s -> %s", (p, expected) => {
      expect(isFullyQualifiedPath(p, "win32")).toBe(expected);
    });
  });

  describe("diagnostic logging for auth discovery", () => {
    let savedLogOverrides: Record<string, string>;

    beforeEach(() => {
      savedLogOverrides = getLogLevelOverrides();
      // The miss logs at debug on purpose (see checkAuth); pin that floor so
      // these assertions don't lean on the ambient default.
      setLogLevelOverrides({ "*": "debug" });
      logBuffer.clear();
    });

    afterEach(() => {
      setLogLevelOverrides(savedLogOverrides);
      logBuffer.clear();
    });

    const authMissPaths = (agentId: string): string[][] =>
      logBuffer
        .getFiltered({ sources: ["main:CliAvailabilityService"] })
        .map((entry) => entry.context as { agentId?: unknown; checkedPaths?: unknown } | undefined)
        .filter((context) => context?.agentId === agentId && Array.isArray(context.checkedPaths))
        .map((context) => context!.checkedPaths as string[]);

    it("logs exactly once when auth discovery finds no credential", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "copilot") return Buffer.from("");
        throw new Error("not found");
      });

      const result = await service.checkAvailability();
      // Binary on PATH, no auth detected → `unauthenticated`.
      expect(result.copilot).toBe("unauthenticated");
      expect(service.getDetails()!.copilot?.authConfirmed).toBe(false);

      const copilotLogs = authMissPaths("copilot");
      // One check, one miss — no duplicate log per agent.
      expect(copilotLogs).toHaveLength(1);
      expect(copilotLogs[0].some((p) => p.includes(join(".copilot", "config.json")))).toBe(true);
    });

    it("logs Kiro auth discovery miss listing the AWS SSO token path that was checked", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "kiro-cli") return Buffer.from("");
        throw new Error("not found");
      });
      mockedAccess.mockRejectedValue(new Error("ENOENT"));

      await service.checkAvailability();

      const kiroLogs = authMissPaths("kiro");
      expect(kiroLogs).toHaveLength(1);
      expect(
        kiroLogs[0].some((p) => p.includes(join(".aws", "sso", "cache", "kiro-auth-token.json")))
      ).toBe(true);
    });

    it("does NOT log when auth check is short-circuited by envVar (OPENAI_API_KEY)", async () => {
      process.env.OPENAI_API_KEY = "sk-test";
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "codex") return Buffer.from("");
        throw new Error("not found");
      });

      const result = await service.checkAvailability();
      expect(result.codex).toBe("ready");
      expect(service.getDetails()!.codex?.authConfirmed).toBe(true);

      expect(authMissPaths("codex")).toHaveLength(0);
    });

    it("does NOT emit a discovery-miss log when the auth check timed out", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      vi.useFakeTimers();
      try {
        mockedExecFileSync.mockImplementation((_file, args) => {
          if (cmdOf(args) === "copilot") return Buffer.from("");
          throw new Error("not found");
        });
        // Copilot's auth config probe misses only after the auth budget has
        // decided the race, so the miss path still runs to completion — late,
        // which is exactly when an unguarded log would fire. Other agents'
        // fs.access probes must reject straight away or they'd stall the
        // batch under fake timers.
        const copilotConfig = join(homedir(), ".copilot/config.json");
        mockedAccess.mockImplementation(async (p) => {
          if (String(p) === copilotConfig) {
            await new Promise((resolve) => setTimeout(resolve, 5_000));
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        });

        const checkPromise = service.checkAvailability();
        // Past both the 3s auth budget and the late 5s miss.
        await vi.advanceTimersByTimeAsync(6_000);
        const result = await checkPromise;

        // Binary found, auth inconclusive due to timeout → unauthenticated.
        expect(result.copilot).toBe("unauthenticated");
        expect(service.getDetails()!.copilot?.authConfirmed).toBe(false);

        // No discovery-miss log should fire — the timeout decided the state.
        expect(authMissPaths("copilot")).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does NOT log when auth file is found (success path)", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "copilot") return Buffer.from("");
        throw new Error("not found");
      });
      mockedAccess.mockResolvedValue(undefined);

      await service.checkAvailability();

      expect(authMissPaths("copilot")).toHaveLength(0);
    });
  });

  describe("blocked state (security software / permissions)", () => {
    // Neither platform spawns a PATH probe (POSIX walks PATH in-process,
    // Windows reads its directories), so "blocked" comes from the native-path
    // and spawn checks below, which touch the binary itself.
    it("reports 'blocked' when a native-path binary exists but fs.access returns EACCES", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Force the shell probe to miss Claude so the native path fallback runs.
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        }
        return Buffer.from("");
      });

      // The home-relative claude path is probed — return EACCES for it.
      const claudeNative = join(homedir(), ".local/bin/claude");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === claudeNative) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result.claude).toBe("blocked");

      const details = service.getDetails();
      expect(details!.claude?.state).toBe("blocked");
      expect(details!.claude?.resolvedPath).toBe(claudeNative);
      expect(details!.claude?.blockReason).toBe("permissions");
      expect(details!.claude?.via).toBe("native");
    });
    it("reports 'blocked' for security when fs.access on a native-path binary returns EPERM (Santa / CrowdStrike / Defender)", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        }
        return Buffer.from("");
      });

      const claudeNative = join(homedir(), ".local/bin/claude");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === claudeNative) {
          throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        }
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result.claude).toBe("blocked");

      const details = service.getDetails();
      expect(details!.claude?.state).toBe("blocked");
      expect(details!.claude?.resolvedPath).toBe(claudeNative);
      expect(details!.claude?.blockReason).toBe("security");
      expect(details!.claude?.via).toBe("native");
      expect(details!.claude?.message).toMatch(/EPERM/);
    });
  });

  describe("native path fallback", () => {
    it("detects Claude via ~/.local/bin/claude when PATH lookup fails", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Shell probe fails for claude.
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        }
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      // Native Claude path exists and is executable.
      const claudeNative = join(homedir(), ".local/bin/claude");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === claudeNative) return;
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      // Binary discovered via native path → "ready" (auth not a launch gate).
      // The missing auth file surfaces as `authConfirmed: false` in the detail.
      expect(result.claude).toBe("unauthenticated");

      const details = service.getDetails();
      expect(details!.claude?.state).toBe("unauthenticated");
      expect(details!.claude?.resolvedPath).toBe(claudeNative);
      expect(details!.claude?.via).toBe("native");
      expect(details!.claude?.authConfirmed).toBe(false);
    });

    it("captures the resolved path from `which` stdout", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n");
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const details = service.getDetails();
      expect(details!.claude?.resolvedPath).toBe("/opt/homebrew/bin/claude");
      expect(details!.claude?.via).toBe("which");
    });

    it("only probes native paths after which/where returns ENOENT", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => Buffer.from("/usr/local/bin/claude"));

      await service.checkAvailability();

      // No agent ever needs the native fallback because `which` succeeded
      // for every agent — fs.access must not be called for the Claude
      // native path probe. (Auth-file probes still run via fs.access, so
      // filter to Claude-specific executable probes.)
      const nativeProbes = mockedAccess.mock.calls.filter(
        (call) =>
          String(call[0]).includes(".local/bin/claude") ||
          String(call[0]).includes("WinGet\\Links\\claude.exe")
      );
      expect(nativeProbes).toHaveLength(0);
    });
  });

  describe("getDetails()", () => {
    it("refreshes details when checkAvailability() reruns with different results", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from("/usr/local/bin/claude"));
      await service.checkAvailability();
      expect(service.getDetails()!.claude?.state).not.toBe("missing");

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      await service.refresh();

      // With shell + native + npm-global all missing, state is "missing".
      expect(service.getDetails()!.claude?.state).toBe("missing");
      expect(service.getDetails()!.claude?.resolvedPath).toBeNull();
    });
  });

  describe("npm-global fallback probe", () => {
    it("detects agent via `<npm prefix>/bin/<cmd>` shim when PATH + native paths miss", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Shell probe misses for every agent.
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      // Any `npm config get prefix` call returns a fake prefix; all other
      // async execFile calls (WSL probes) ENOENT.
      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const file = args[0] as string;
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        if (file === "npm") {
          queueMicrotask(() => callback?.(null, "/Users/test/.npm-global\n"));
        } else {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          queueMicrotask(() => callback?.(err));
        }
        return {} as never;
      }) as never);

      // Only the Gemini shim exists on disk.
      const geminiShim = join("/Users/test/.npm-global", "bin", "gemini");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === geminiShim) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result.gemini).toBe("unauthenticated");

      const details = service.getDetails();
      expect(details!.gemini?.state).toBe("unauthenticated");
      expect(details!.gemini?.via).toBe("npm-global");
      expect(details!.gemini?.resolvedPath).toBe(geminiShim);

      // Exact probe form — guards against regressions in `npm config get prefix`.
      const npmCall = mockedExecFile.mock.calls.find((c) => c[0] === "npm");
      expect(npmCall?.[1]).toEqual(["config", "get", "prefix"]);
    });

    it("returns 'missing' on npx-cache-only hits (regression guard for #5641)", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      // Shell probe misses; simulate a system where `npx gemini` has been run
      // (so ~/.npm/_npx is populated) but `npm install -g @google/gemini-cli`
      // was never executed — the global bin shim does not exist.
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const file = args[0] as string;
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        if (file === "npm") {
          queueMicrotask(() => callback?.(null, "/Users/test/.npm-global\n"));
        } else {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          queueMicrotask(() => callback?.(err));
        }
        return {} as never;
      }) as never);

      // No shim files exist.
      mockedAccess.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

      const result = await service.checkAvailability();
      expect(result.gemini).toBe("missing");
      expect(result.claude).toBe("missing");
      expect(result.codex).toBe("missing");

      const details = service.getDetails();
      expect(details!.gemini?.state).toBe("missing");
      expect(details!.gemini?.resolvedPath).toBeNull();

      // Explicit non-invocation guard — the old probe shelled out to `npx`
      // and reported `ready` off `~/.npm/_npx` cache hits. Ensure no
      // execFile call targets `npx` under the new implementation.
      const npxCalls = mockedExecFile.mock.calls.filter((c) => c[0] === "npx");
      expect(npxCalls).toHaveLength(0);
    });

    it("probes `<prefix>\\<cmd>.cmd` on Windows (no bin subdirectory)", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      // npm is a `.cmd` on Windows, found in PATH and run through cmd.exe by
      // absolute path; Node's own npm.cmd is not a shim that can be unwrapped.
      const npmCmd = "C:\\Program Files\\nodejs\\npm.cmd";
      process.env.PATH = "C:\\Program Files\\nodejs";
      virtualWindowsFiles.set({
        [npmCmd]:
          '@ECHO OFF\r\nSETLOCAL\r\n"%~dp0\\node.exe" "%~dp0\\npm-cli.js" %*\r\nCALL :x\r\n',
      });
      try {
        mockedExecFileSync.mockImplementation(() => {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        });

        mockedExecFile.mockImplementation(((...args: unknown[]) => {
          const [file, fileArgs] = args as [string, string[]];
          const callback = args.find(
            (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
          );
          if (
            /\\System32\\cmd\.exe$/i.test(file) &&
            fileArgs.at(-1)?.toLowerCase().includes(npmCmd.toLowerCase())
          ) {
            queueMicrotask(() => callback?.(null, "C\\:\\Users\\test\\AppData\\Roaming\\npm\n"));
          } else {
            const err = Object.assign(new Error("not found"), { code: "ENOENT" });
            queueMicrotask(() => callback?.(err));
          }
          return {} as never;
        }) as never);

        // Windows shim convention: <prefix>\<cmd>.cmd (no bin/ segment).
        const geminiShim = join("C\\:\\Users\\test\\AppData\\Roaming\\npm", "gemini.cmd");
        mockedAccess.mockImplementation(async (p) => {
          if (String(p) === geminiShim) return;
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        });

        const result = await service.checkAvailability();
        expect(result.gemini).toBe("unauthenticated");

        const details = service.getDetails();
        expect(details!.gemini?.via).toBe("npm-global");
        expect(details!.gemini?.resolvedPath).toBe(geminiShim);
        const npmCall = mockedExecFile.mock.calls.find((c) => String(c[0]).endsWith("cmd.exe"));
        // PATHEXT spells the extension the resolver appended (`.CMD` by default).
        expect((npmCall?.[1] as string[]).map((arg) => arg.toLowerCase())).toEqual([
          "/d",
          "/s",
          "/v:off",
          "/c",
          `""${npmCmd.toLowerCase()}" config get prefix"`,
        ]);
        expect(npmCall?.[2]).toEqual(expect.objectContaining({ windowsVerbatimArguments: true }));
        expect(mockedExecFile.mock.calls.some((c) => c[0] === "npm")).toBe(false);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
      }
    });

    it("never runs a bare npm on Windows when PATH has none", async () => {
      // A bare name would be looked up in the working directory first.
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = ".;C:\\tools";
      try {
        mockedExecFileSync.mockImplementation(() => {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        });

        const result = await service.checkAvailability();

        expect(result.gemini).toBe("missing");
        const spawned = mockedExecFile.mock.calls.map((c) => String(c[0]));
        expect(spawned.every((file) => /^[A-Za-z]:\\/.test(file))).toBe(true);
        expect(spawned.some((file) => /npm/i.test(file))).toBe(false);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
      }
    });

    it("classifies shim EACCES as 'blocked'", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const file = args[0] as string;
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        if (file === "npm") {
          queueMicrotask(() => callback?.(null, "/Users/test/.npm-global\n"));
        } else {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          queueMicrotask(() => callback?.(err));
        }
        return {} as never;
      }) as never);

      const geminiShim = join("/Users/test/.npm-global", "bin", "gemini");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === geminiShim) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result.gemini).toBe("blocked");

      const details = service.getDetails();
      expect(details!.gemini?.state).toBe("blocked");
      expect(details!.gemini?.blockReason).toBe("permissions");
      expect(details!.gemini?.via).toBe("npm-global");
      expect(details!.gemini?.resolvedPath).toBe(geminiShim);
    });

    it("fires exactly one npm-global probe per agent with npmGlobalPackage", async () => {
      // Shell probe misses for all agents, so every agent walks the full
      // fallback chain. Only the 5 agents declaring an npm package
      // (claude, gemini, codex, qwen via npmGlobalPackage; amp via packages.npm)
      // should reach the npm-global layer — the others must not trigger npm.
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        const err = Object.assign(new Error("not found"), { code: "ENOENT" });
        queueMicrotask(() => callback?.(err));
        return {} as never;
      }) as never);

      await service.checkAvailability();

      const npmCalls = mockedExecFile.mock.calls.filter((c) => c[0] === "npm");
      // With the per-checkId cache, all npm-backed agents share a single
      // `npm config get prefix` call instead of issuing one per agent.
      expect(npmCalls).toHaveLength(1);
      // Deterministic probe form — guards against arg-drift regressions.
      for (const call of npmCalls) {
        expect(call[1]).toEqual(["config", "get", "prefix"]);
      }
    });

    it("re-issues `npm config get prefix` after refresh() invalidates the cache", async () => {
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        const err = Object.assign(new Error("not found"), { code: "ENOENT" });
        queueMicrotask(() => callback?.(err));
        return {} as never;
      }) as never);

      await service.checkAvailability();
      expect(mockedExecFile.mock.calls.filter((c) => c[0] === "npm")).toHaveLength(1);

      await service.refresh();
      expect(mockedExecFile.mock.calls.filter((c) => c[0] === "npm")).toHaveLength(2);
    });

    it("caches a successful npm prefix and reuses it across all npm-backed agents", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const file = args[0] as string;
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        if (file === "npm") {
          queueMicrotask(() => callback?.(null, "/Users/test/.npm-global\n"));
        } else {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          queueMicrotask(() => callback?.(err));
        }
        return {} as never;
      }) as never);

      const claudeShim = join("/Users/test/.npm-global", "bin", "claude");
      const geminiShim = join("/Users/test/.npm-global", "bin", "gemini");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === claudeShim || String(p) === geminiShim) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      await service.checkAvailability();

      const npmCalls = mockedExecFile.mock.calls.filter((c) => c[0] === "npm");
      expect(npmCalls).toHaveLength(1);
      expect(service.getDetails()!.claude?.via).toBe("npm-global");
      expect(service.getDetails()!.gemini?.via).toBe("npm-global");
    });
  });

  // The installers add their bin directory to the user PATH; the native paths
  // only cover a PATH Daintree inherited before that (#15622).
  describe("Antigravity standalone install", () => {
    const installed = join(homedir(), ".local", "bin", "agy");

    it("finds agy in ~/.local/bin when PATH misses it", async () => {
      const { access } = await import("fs/promises");
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      vi.mocked(access).mockImplementation(async (p) => {
        if (String(p) === installed) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();

      expect(result.antigravity).not.toBe("missing");
      expect(service.getDetails()!.antigravity?.via).toBe("native");
      expect(service.getDetails()!.antigravity?.resolvedPath).toBe(installed);
    });

    it("launches the PATH copy when both exist", async () => {
      const { access } = await import("fs/promises");
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "agy") return Buffer.from("/opt/agy/bin/agy\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      vi.mocked(access).mockImplementation(async (p) => {
        if (String(p) === installed) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      await service.checkAvailability();

      expect(service.getDetails()!.antigravity?.via).toBe("which");
      expect(service.getDetails()!.antigravity?.resolvedPath).toBe("/opt/agy/bin/agy");
    });
  });

  describe("extended native path coverage", () => {
    it("detects cursor-agent via the macOS app-bundle sidecar when only Cursor.app is installed", async () => {
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const appBundleNative = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor-agent";
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === appBundleNative) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result.cursor).toBe("unauthenticated");

      const details = service.getDetails();
      expect(details!.cursor?.resolvedPath).toBe(appBundleNative);
      expect(details!.cursor?.via).toBe("native");
    });
  });

  describe("packages.npm alias (replaces deprecated npmGlobalPackage)", () => {
    afterEach(async () => {
      const { setUserRegistry } = await import("../../../shared/config/agentRegistry.js");
      setUserRegistry({});
    });

    it("activates the npm-global probe via packages.npm when npmGlobalPackage is unset", async () => {
      const { setUserRegistry } = await import("../../../shared/config/agentRegistry.js");
      setUserRegistry({
        "npm-pkg-test": {
          id: "npm-pkg-test",
          name: "Npm Pkg Test",
          command: "npm-pkg-test",
          color: "#abcdef",
          iconId: "npm-pkg-test",
          supportsContextInjection: false,
          packages: { npm: "@scope/npm-pkg-test" },
        },
      });
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const file = args[0] as string;
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        if (file === "npm") {
          queueMicrotask(() => callback?.(null, "/Users/test/.npm-global\n"));
        } else {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          queueMicrotask(() => callback?.(err));
        }
        return {} as never;
      }) as never);

      const shim = join("/Users/test/.npm-global", "bin", "npm-pkg-test");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === shim) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result["npm-pkg-test"]).toBe("ready");
      expect(service.getDetails()!["npm-pkg-test"]?.via).toBe("npm-global");
    });
  });

  describe("PyPI probe synthesis (packages.pypi)", () => {
    // Stand-up a user-defined agent with `packages.pypi`. CliAvailabilityService
    // walks the effective registry, so userRegistry entries get the same probe
    // pipeline as built-ins.
    const setupPypiAgent = async () => {
      const { setUserRegistry } = await import("../../../shared/config/agentRegistry.js");
      setUserRegistry({
        "py-test": {
          id: "py-test",
          name: "Py Test",
          command: "py-test",
          color: "#abcdef",
          iconId: "py-test",
          supportsContextInjection: false,
          packages: { pypi: "py-test-pkg" },
        },
      });
    };

    afterEach(async () => {
      const { setUserRegistry } = await import("../../../shared/config/agentRegistry.js");
      setUserRegistry({});
    });

    it("detects a PyPI-distributed agent via uv tool symlink at ~/.local/bin/<cmd>", async () => {
      await setupPypiAgent();
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const uvSymlink = join(homedir(), ".local/bin/py-test");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === uvSymlink) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result["py-test"]).toBe("ready");
      expect(service.getDetails()!["py-test"]?.resolvedPath).toBe(uvSymlink);
      expect(service.getDetails()!["py-test"]?.via).toBe("native");
    });

    it("falls through to ~/.local/share/uv/tools/<pkg>/bin/<cmd> when ~/.local/bin misses", async () => {
      await setupPypiAgent();
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const uvVenvBin = join(homedir(), ".local/share/uv/tools/py-test-pkg/bin/py-test");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === uvVenvBin) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result["py-test"]).toBe("ready");
      expect(service.getDetails()!["py-test"]?.resolvedPath).toBe(uvVenvBin);
    });

    it("detects pipx-installed agent at ~/.local/share/pipx/venvs/<pkg>/bin/<cmd>", async () => {
      await setupPypiAgent();
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const pipxBin = join(homedir(), ".local/share/pipx/venvs/py-test-pkg/bin/py-test");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === pipxBin) return;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result["py-test"]).toBe("ready");
      expect(service.getDetails()!["py-test"]?.resolvedPath).toBe(pipxBin);
    });

    it("surfaces 'blocked' when a PyPI path exists but execution is denied (EACCES)", async () => {
      await setupPypiAgent();
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      const uvSymlink = join(homedir(), ".local/bin/py-test");
      mockedAccess.mockImplementation(async (p) => {
        if (String(p) === uvSymlink) {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const result = await service.checkAvailability();
      expect(result["py-test"]).toBe("blocked");
      expect(service.getDetails()!["py-test"]?.via).toBe("native");
      expect(service.getDetails()!["py-test"]?.resolvedPath).toBe(uvSymlink);
    });

    it("does not synthesise PyPI paths when packages.pypi is unset", async () => {
      // Agents that legitimately declare `packages.pypi` (mistral, aider)
      // SHOULD probe uv/pipx layouts; every other built-in does not, and must not
      // produce PyPI-shaped fs.access calls. This guards against accidental
      // probing when an agent has e.g. `npmGlobalPackage` only.
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      mockedAccess.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

      await service.checkAvailability();

      // Filter out paths synthesised for agents whose `packages.pypi`
      // legitimately triggers uv/pipx probing (mistral, aider). Open Interpreter
      // left PyPI for a standalone installer (#15567), so its paths are not exempt.
      // Remaining probed paths must not include any uv/pipx layouts.
      // Normalize separators so substring checks work regardless of host OS
      // (Windows runners produce backslashed paths post-`path.join`).
      const norm = (s: string) => s.replace(/\\/g, "/");
      const allProbedPaths = mockedAccess.mock.calls.map((c) => norm(String(c[0])));
      const probedPaths = allProbedPaths.filter(
        (p) => !p.includes("mistral") && !p.includes("/vibe") && !p.includes("aider")
      );
      expect(probedPaths.some((p) => p.includes(".local/share/uv/tools"))).toBe(false);
      expect(probedPaths.some((p) => p.includes(".local/share/pipx/venvs"))).toBe(false);

      // Aider declares packages.pypi so its uv/pipx paths SHOULD be probed.
      const aiderUvPaths = allProbedPaths.filter(
        (p) => p.includes(".local/share/uv/tools") && p.includes("aider")
      );
      const aiderPipxPaths = allProbedPaths.filter(
        (p) => p.includes(".local/share/pipx/venvs") && p.includes("aider")
      );
      expect(aiderUvPaths.length > 0 || aiderPipxPaths.length > 0).toBe(true);
    });
  });

  describe("WSL fallback probe (Windows)", () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
    });
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
    });

    it("detects Codex via WSL when shell, native, and npm-global all miss", async () => {
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const argv = args[1] as string[];
        const callback = args.find(
          (a): a is (err: unknown, stdout?: unknown) => void => typeof a === "function"
        );

        // wsl.exe --list --verbose: return a UTF-16LE-encoded distro list
        // with a BOM, simulating older Windows builds that don't honor
        // WSL_UTF8=1. The `*` marker on Ubuntu identifies it as the default;
        // Debian is registered first but is not the default (issue #7944).
        if (argv?.[0] === "--list") {
          const text =
            "  NAME            STATE           VERSION\r\n" +
            "  Debian          Stopped         2\r\n" +
            "* Ubuntu          Running         2\r\n";
          const utf16 = Buffer.concat([
            Buffer.from([0xff, 0xfe]), // BOM
            Buffer.from(text, "utf16le"),
          ]);
          queueMicrotask(() => callback?.(null, utf16));
          return {} as never;
        }

        // wsl.exe -d Ubuntu -e codex --version: succeed for codex.
        if (argv?.[0] === "-d" && argv?.[3] === "codex") {
          queueMicrotask(() => callback?.(null, "codex 1.0.0"));
          return {} as never;
        }

        const err = Object.assign(new Error("not found"), { code: "ENOENT" });
        queueMicrotask(() => callback?.(err));
        return {} as never;
      }) as never);

      const result = await service.checkAvailability();
      // WSL-detected agents are capped at "installed" — launching through
      // wsl.exe from the PTY host isn't wired up yet, so surfacing them as
      // "ready" would lead to silent-ENOENT clicks.
      expect(result.codex).toBe("installed");

      const details = service.getDetails();
      expect(details!.codex?.via).toBe("wsl");
      expect(details!.codex?.wslDistro).toBe("Ubuntu");
      expect(details!.codex?.resolvedPath).toBe("wsl:Ubuntu");
      expect(details!.codex?.message).toMatch(/WSL/);
    });

    it("skips WSL probe for agents without supportsWsl flag", async () => {
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      await service.checkAvailability();

      // wsl.exe should never appear in execFile calls for agents without
      // supportsWsl: true. Codex has the flag, and its npm-global probe
      // (via `npm config get prefix`) fails under the default mock, so WSL
      // *is* reached for Codex. Verify via the file arg that no NON-Codex
      // agent triggered wsl.exe.
      const wslCalls = mockedExecFile.mock.calls.filter((c) => /wsl\.exe$/i.test(String(c[0])));
      // Two expected calls: --list (to enumerate distros) + one -d probe.
      // Those fire because Codex has supportsWsl. No agent besides Codex
      // should produce wsl.exe invocations.
      for (const call of wslCalls) {
        const argv = call[1] as string[];
        if (argv?.includes("-e")) {
          // Command arg sits after `-e`.
          const cmdIdx = argv.indexOf("-e");
          expect(argv[cmdIdx + 1]).toBe("codex");
        }
      }
    });
  });

  describe("duplicate CLI detection (#6054)", () => {
    const mockedBroadcast = vi.mocked(broadcastToRenderer);

    it("captures every PATH match into allResolvedPaths", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const detail = service.getDetails()!.claude!;
      expect(detail.resolvedPath).toBe("/opt/homebrew/bin/claude");
      expect(detail.allResolvedPaths).toEqual([
        "/opt/homebrew/bin/claude",
        "/Users/x/.local/bin/claude",
      ]);
    });

    it("emits a one-time warning toast per agent when duplicates exist", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(1);
      const payload = toastCalls[0][1] as {
        type: string;
        title: string;
        message: string;
      };
      expect(payload.type).toBe("warning");
      expect(payload.title).toBe("Multiple Claude installations found");
      expect(payload.message).toContain("/opt/homebrew/bin/claude");
      expect(payload.message).toContain("/Users/x/.local/bin/claude");
    });

    it("keeps the warning for a later pass while nobody could be shown it", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        return Buffer.from("");
      });
      vi.mocked(hasBroadcastAudience).mockReturnValueOnce(false);

      await service.checkAvailability();

      const toasts = () =>
        mockedBroadcast.mock.calls.filter((call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST);
      expect(toasts()).toHaveLength(0);
      expect(storeBackingMap.get("orchestrationMilestones")).toBeUndefined();

      await service.refresh();

      expect(toasts()).toHaveLength(1);
      expect(storeBackingMap.get("orchestrationMilestones")).toMatchObject({
        "duplicate-cli-warning:claude": true,
      });
    });

    it("names the agent so the toast can open its copies, and reports without advising", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const payload = mockedBroadcast.mock.calls.find(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      )?.[1] as { message: string; agentCliCopies?: { agentId: string } };
      expect(payload.agentCliCopies).toEqual({ agentId: "claude" });
      expect(payload.message).toBe(
        "Launches /opt/homebrew/bin/claude. Also found: /Users/x/.local/bin/claude."
      );
    });

    it("does not re-fire the toast on subsequent refresh() calls (milestone guard)", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        return Buffer.from("");
      });

      await service.checkAvailability();
      mockedBroadcast.mockClear();

      await service.refresh();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(0);
    });

    it("stays silent for an agent already warned in a previous session", async () => {
      // The flags live under the legacy `orchestrationMilestones` key beside
      // retired celebratory-toast ids; both must survive the next write.
      storeBackingMap.set("orchestrationMilestones", {
        "duplicate-cli-warning:claude": true,
        "first-task-complete": true,
      });
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude" || argv?.[1] === "gemini") {
          return Buffer.from(`/opt/homebrew/bin/${argv[1]}\n/Users/x/.local/bin/${argv[1]}\n`);
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(1);
      expect((toastCalls[0][1] as { title: string }).title).toBe(
        "Multiple Gemini installations found"
      );
      expect(storeBackingMap.get("orchestrationMilestones")).toEqual({
        "duplicate-cli-warning:claude": true,
        "duplicate-cli-warning:gemini": true,
        "first-task-complete": true,
      });
    });

    it("warns once per agent even when the milestone never persists", async () => {
      // The persisted milestone is read fresh at the top of every pass, so it
      // only dedupes passes that are far enough apart for `store.set` to have
      // landed. When it has not — an overlapping re-check, or a store write
      // that fails — every pass saw an empty map and broadcast again, and the
      // same warning appeared in the notification centre more than once.
      //
      // The invariant is "one warning per agent per process", not "the store
      // was written", so this pins it with persistence removed entirely.
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        return Buffer.from("");
      });

      // Wiping the key after each pass is what a write that never landed looks
      // like from the next pass's point of view.
      storeBackingMap.delete("orchestrationMilestones");
      await service.checkAvailability();
      storeBackingMap.delete("orchestrationMilestones");
      await service.refresh();
      storeBackingMap.delete("orchestrationMilestones");
      await service.refresh();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(1);
    });

    it("does not emit a toast when only one PATH match is found", async () => {
      mockedExecFileSync.mockImplementation(() => Buffer.from("/opt/homebrew/bin/claude\n"));

      await service.checkAvailability();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(0);

      const detail = service.getDetails()!.claude!;
      expect(detail.allResolvedPaths).toBeUndefined();
    });

    it("dedupes Windows PATH matches that share a directory (.cmd + .exe)", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = "C:\\Users\\x\\AppData\\Roaming\\npm";
      // Same npm-global directory, two extensions — counts as one install.
      virtualWindowsFiles.set({
        "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd": "",
        "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.exe": "",
      });
      try {
        await service.checkAvailability();

        const detail = service.getDetails()!.claude!;
        // Only one unique install after dedup, so `allResolvedPaths` is
        // intentionally omitted — the field signals duplicates only.
        expect(detail.allResolvedPaths).toBeUndefined();
        expect(detail.resolvedPath).toBe("C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd");

        const toastCalls = mockedBroadcast.mock.calls.filter(
          (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
        );
        expect(toastCalls).toHaveLength(0);
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("takes the Windows .cmd shim beside npm's extensionless sh script", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = "C:\\npm\\prefix\\";
      virtualWindowsFiles.set({
        "C:\\npm\\prefix\\claude": "",
        "C:\\npm\\prefix\\claude.cmd": "",
        "C:\\npm\\prefix\\claude.ps1": "",
      });
      try {
        await service.checkAvailability();

        const detail = service.getDetails()!.claude!;
        expect(detail.allResolvedPaths).toBeUndefined();
        expect(detail.resolvedPath).toBe("C:\\npm\\prefix\\claude.cmd");

        const toastCalls = mockedBroadcast.mock.calls.filter(
          (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
        );
        expect(toastCalls).toHaveLength(0);
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("counts only matches in absolute PATH entries, in PATH order", async () => {
      // The working directory and relative PATH entries are never searched, so
      // a same-named file there is not an install.
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = ".;tools;C:\\Users\\x\\scoop\\shims;C:\\Users\\x\\AppData\\Roaming\\npm";
      virtualWindowsFiles.set({
        "C:\\Windows\\System32\\claude.exe": "",
        "C:\\Windows\\System32\\tools\\claude.exe": "",
        "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd": "",
        "C:\\Users\\x\\scoop\\shims\\claude.exe": "",
      });
      try {
        await service.checkAvailability();

        const detail = service.getDetails()!.claude!;
        expect(detail.resolvedPath).toBe("C:\\Users\\x\\scoop\\shims\\claude.exe");
        expect(detail.allResolvedPaths).toEqual([
          "C:\\Users\\x\\scoop\\shims\\claude.exe",
          "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd",
        ]);
        const toastCalls = mockedBroadcast.mock.calls.filter(
          (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
        );
        expect(toastCalls).toHaveLength(1);
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("reports an agent missing when it sits only outside PATH", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = ".;C:\\tools";
      virtualWindowsFiles.set({ "C:\\Windows\\System32\\claude.exe": "" });
      try {
        const result = await service.checkAvailability();

        expect(result.claude).toBe("missing");
        expect(service.getDetails()!.claude!.resolvedPath).toBeNull();
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          writable: true,
        });
      }
    });

    it("emits separate toasts per agent when multiple agents have duplicates", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        const cmd = argv?.[1];
        if (cmd === "claude") {
          return Buffer.from("/opt/homebrew/bin/claude\n/Users/x/.local/bin/claude\n");
        }
        if (cmd === "gemini") {
          return Buffer.from("/opt/homebrew/bin/gemini\n/Users/x/.npm-global/bin/gemini\n");
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(2);
      const titles = toastCalls.map((c) => (c[1] as { title: string }).title);
      expect(titles).toContain("Multiple Claude installations found");
      expect(titles).toContain("Multiple Gemini installations found");
      // One pass's warnings share a group, so they show as one counted toast,
      // and each still crosses to a remote view as its host's warning.
      const groups = toastCalls.map((c) => (c[1] as { group?: { key: string } }).group);
      expect(groups[0]?.key).toBeTruthy();
      expect(groups[1]).toEqual(groups[0]);
      for (const call of toastCalls) {
        expect(acceptHostPush(CHANNELS.NOTIFICATION_SHOW_TOAST, [call[1]])).toBe(true);
      }
    });

    it("truncates the 'Also found' list and notes how many additional copies remain", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const argv = args as string[] | undefined;
        if (argv?.[1] === "claude") {
          return Buffer.from(
            "/a/bin/claude\n/b/bin/claude\n/c/bin/claude\n/d/bin/claude\n/e/bin/claude\n"
          );
        }
        return Buffer.from("");
      });

      await service.checkAvailability();

      const toastCalls = mockedBroadcast.mock.calls.filter(
        (call) => call[0] === CHANNELS.NOTIFICATION_SHOW_TOAST
      );
      expect(toastCalls).toHaveLength(1);
      const message = (toastCalls[0][1] as { message: string }).message;
      expect(message).toContain("Launches /a/bin/claude");
      expect(message).toContain("/b/bin/claude");
      expect(message).toContain("/c/bin/claude");
      // Tail entries should be summarized, not enumerated, to keep the toast short.
      expect(message).not.toContain("/d/bin/claude");
      expect(message).not.toContain("/e/bin/claude");
      expect(message).toContain("and 2 more");
    });
  });

  describe("findCopies (#16409)", () => {
    const claudeConfig = () => getAgentConfig("claude")!;
    // Mocking process.platform does not change the host's path.join implementation.
    const nativeCopy = join("/Users/test", ".local", "bin", "claude");
    const npmCopy = join("/npm-prefix", "bin", "claude");

    /** Claude on PATH at `onPath`, npm's global prefix at `npmPrefix`, and these files on disk. */
    async function arrange(options: {
      onPath?: string[];
      files?: string[];
      npmPrefix?: string;
    }): Promise<void> {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude" && options.onPath) {
          return Buffer.from(`${options.onPath.join("\n")}\n`);
        }
        throw new Error("not found");
      });
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(async (path) => {
        if (options.files?.includes(String(path))) return;
        throw new Error("ENOENT");
      });
      if (options.npmPrefix) {
        mockedExecFile.mockImplementation(((...args: unknown[]) => {
          const callback = args.find(
            (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
          );
          queueMicrotask(() => callback?.(null, `${options.npmPrefix}\n`));
          return {} as never;
        }) as never);
      }
    }

    it("goes through every layer, not just the first that answered, launching copy first", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: [nativeCopy, npmCopy],
        npmPrefix: "/npm-prefix",
      });
      await service.checkAvailability();

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "/opt/homebrew/bin/claude",
        "/usr/local/bin/claude",
        nativeCopy,
        npmCopy,
      ]);
    });

    it("finds a copy the check never reached, when the launching one came from a later layer", async () => {
      // Nothing on PATH, so the native layer answered the check first.
      await arrange({
        files: [nativeCopy, npmCopy],
        npmPrefix: "/npm-prefix",
      });
      await service.checkAvailability();
      expect(service.getDetails()!.claude?.via).toBe("native");

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        nativeCopy,
        npmCopy,
      ]);
    });

    it("counts a symlink and its target as one copy across layers, keeping the launching spelling", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude"],
        files: [nativeCopy, npmCopy, "/real/claude"],
        npmPrefix: "/npm-prefix",
      });
      const { realpath } = await import("fs/promises");
      const links: Record<string, string> = {
        "/opt/homebrew/bin/claude": "/real/claude",
        [npmCopy]: "/real/claude",
      };
      vi.mocked(realpath).mockImplementation(
        (async (path: string) => links[path] ?? path) as never
      );
      await service.checkAvailability();

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "/opt/homebrew/bin/claude",
        nativeCopy,
      ]);
    });

    it("treats one Windows install directory as one copy, whatever its case", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = "C:\\Tools;C:\\Other";
      virtualWindowsFiles.set({
        "C:\\Tools\\claude.cmd": "",
        "C:\\Other\\claude.cmd": "",
      });
      const details = service.getDetails()!;
      details.claude = { ...details.claude!, resolvedPath: "c:\\TOOLS\\claude.cmd" };

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "c:\\TOOLS\\claude.cmd",
        "C:\\Other\\claude.cmd",
      ]);
    });

    it("keeps Windows links into one shared directory apart, as different files", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = "C:\\A;C:\\B";
      virtualWindowsFiles.set({ "C:\\A\\claude.exe": "", "C:\\B\\claude.exe": "" });
      const { realpath } = await import("fs/promises");
      vi.mocked(realpath).mockImplementation((async (path: string) =>
        path.startsWith("C:\\A")
          ? "C:\\versions\\claude-1.exe"
          : "C:\\versions\\claude-2.exe") as never);
      const details = service.getDetails()!;
      details.claude = { ...details.claude!, resolvedPath: "C:\\A\\claude.exe" };

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "C:\\A\\claude.exe",
        "C:\\B\\claude.exe",
      ]);
    });

    it("counts a Windows wrapper beside its executable as one install", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.PATH = "C:\\Tools";
      virtualWindowsFiles.set({ "C:\\Tools\\claude.exe": "" });
      const details = service.getDetails()!;
      details.claude = { ...details.claude!, resolvedPath: "C:\\Tools\\claude.cmd" };

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "C:\\Tools\\claude.cmd",
      ]);
    });

    it("runs a check first when none has published details yet", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "/opt/homebrew/bin/claude",
      ]);
    });

    it("lists nothing for an agent with no launchable copy", async () => {
      await arrange({});
      await service.checkAvailability();

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([]);
    });

    it.each(["blocked", "installed", "missing"] as const)(
      "lists nothing for a %s agent, even with a path on record",
      async (state) => {
        await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
        await service.checkAvailability();
        const details = service.getDetails()!;
        details.claude = { ...details.claude!, state, resolvedPath: "/opt/homebrew/bin/claude" };

        await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([]);
      }
    );

    it("keeps the launching copy when another location never answers", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(() => new Promise<void>(() => {}));

      vi.useFakeTimers();
      try {
        const copies = service.findCopies("claude", claudeConfig());
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(copies).resolves.toEqual(["/opt/homebrew/bin/claude"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts no PATH scan for a listing that spent its deadline waiting for the slot", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      mockedFindAllOnPath.mockClear();
      copySlotHeld.current = true;

      vi.useFakeTimers();
      try {
        const copies = service.findCopies("claude", claudeConfig());
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(copies).resolves.toEqual(["/opt/homebrew/bin/claude"]);
        expect(mockedFindAllOnPath).not.toHaveBeenCalled();
      } finally {
        copySlotHeld.current = false;
        vi.useRealTimers();
      }
    });

    it("starts nothing new once the deadline has passed", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"], npmPrefix: "/npm-prefix" });
      await service.checkAvailability();
      const { access } = await import("fs/promises");
      let release!: () => void;
      const hung = new Promise<void>((_resolve, reject) => {
        release = () => reject(new Error("ENOENT"));
      });
      vi.mocked(access).mockImplementation(() => hung);

      vi.useFakeTimers();
      try {
        const copies = service.findCopies("claude", claudeConfig());
        await vi.advanceTimersByTimeAsync(10_000);
        await copies;
        const probedByDeadline = vi.mocked(access).mock.calls.length;

        // The native path finally answers; the npm shim behind it must stay unprobed.
        release();
        await vi.advanceTimersByTimeAsync(0);

        expect(vi.mocked(access).mock.calls).toHaveLength(probedByDeadline);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks npm for its prefix once per check, however often the page is opened", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"], npmPrefix: "/npm-prefix" });
      await service.checkAvailability();

      await service.findCopies("claude", claudeConfig());
      await service.findCopies("claude", claudeConfig());

      const npmCalls = () => mockedExecFile.mock.calls.filter((call) => call[0] === "npm");
      expect(npmCalls()).toHaveLength(1);

      // A Re-check asks again, and finds a copy under a prefix that has since moved.
      await arrange({
        onPath: ["/opt/homebrew/bin/claude"],
        files: [join("/moved-prefix", "bin", "claude")],
        npmPrefix: "/moved-prefix",
      });
      await service.refresh();
      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "/opt/homebrew/bin/claude",
        join("/moved-prefix", "bin", "claude"),
      ]);
      expect(npmCalls()).toHaveLength(2);
    });
  });

  describe("chosen copy (#16399)", () => {
    const claudeConfig = () => getAgentConfig("claude")!;

    /** Claude on PATH at `onPath`, these files executable, and `chosen` chosen to launch. */
    async function arrange(options: {
      onPath?: string[];
      files?: string[];
      blocked?: string[];
      hung?: string[];
      chosen?: string;
    }): Promise<void> {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude" && options.onPath) {
          return Buffer.from(`${options.onPath.join("\n")}\n`);
        }
        throw new Error("not found");
      });
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(async (path) => {
        if (options.hung?.includes(String(path))) return new Promise<void>(() => {});
        if (options.files?.includes(String(path))) return;
        if (options.blocked?.includes(String(path))) {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
      if (options.chosen !== undefined) {
        storeBackingMap.set("agentCliChoices", { claude: options.chosen });
      }
    }

    it("launches the chosen copy where it is, though another copy wins PATH", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: ["/usr/local/bin/claude"],
        chosen: "/usr/local/bin/claude",
      });

      const availability = await service.checkAvailability();

      const detail = service.getDetails()!.claude!;
      expect(isAgentLaunchable(availability.claude)).toBe(true);
      expect(detail).toMatchObject({
        resolvedPath: "/usr/local/bin/claude",
        via: "chosen",
        chosenPath: "/usr/local/bin/claude",
      });
      // Nothing was searched, so there are no PATH duplicates to warn about either.
      expect(detail.allResolvedPaths).toBeUndefined();
      expect(mockedFindAllOnPath).not.toHaveBeenCalledWith("claude", expect.anything());
      expect(resolveAgentLaunchBaseCommandFor("claude", detail, "posix", undefined)).toBe(
        "/usr/local/bin/claude"
      );
    });

    it("reports a chosen copy that's gone as missing, never the PATH winner", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"], chosen: "/old/bin/claude" });

      const availability = await service.checkAvailability();

      const detail = service.getDetails()!.claude!;
      expect(availability.claude).toBe("missing");
      expect(detail).toMatchObject({
        state: "missing",
        resolvedPath: null,
        chosenPath: "/old/bin/claude",
      });
      expect(detail.message).toMatch(/isn't there any more/);
      expect(resolveAgentLaunchBaseCommandFor("claude", detail, "posix", undefined)).toBe(
        "/old/bin/claude"
      );
    });

    it("reports a chosen copy that can't run as blocked, keeping the choice", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude"],
        blocked: ["/locked/claude"],
        chosen: "/locked/claude",
      });

      const availability = await service.checkAvailability();

      expect(availability.claude).toBe("blocked");
      expect(service.getDetails()!.claude).toMatchObject({
        state: "blocked",
        resolvedPath: "/locked/claude",
        via: "chosen",
        chosenPath: "/locked/claude",
        blockReason: "security",
      });
    });

    it("keeps the choice on an agent whose check ran out of time", async () => {
      // Published before the choice: PATH's copy launched then.
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      expect(service.getDetails()!.claude?.resolvedPath).toBe("/opt/homebrew/bin/claude");

      await arrange({
        onPath: ["/opt/homebrew/bin/claude"],
        hung: ["/slow-mount/claude"],
        chosen: "/slow-mount/claude",
      });
      vi.useFakeTimers();
      try {
        const checked = service.refresh();
        await vi.advanceTimersByTimeAsync(60_000);
        await checked;
      } finally {
        vi.useRealTimers();
      }

      // The earlier result named another copy, so it can't stand in for this one.
      const detail = service.getDetails()!.claude!;
      expect(detail).toMatchObject({
        state: "missing",
        resolvedPath: null,
        chosenPath: "/slow-mount/claude",
      });
      expect(resolveAgentLaunchBaseCommandFor("claude", detail, "posix", undefined)).toBe(
        "/slow-mount/claude"
      );
    });

    it("lists the other copies to choose from while the chosen one can't launch", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        chosen: "/old/bin/claude",
      });
      await service.checkAvailability();

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "/opt/homebrew/bin/claude",
        "/usr/local/bin/claude",
      ]);
    });

    it("lists the chosen copy first, then the others it found", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: ["/usr/local/bin/claude"],
        chosen: "/usr/local/bin/claude",
      });
      await service.checkAvailability();

      await expect(service.findCopies("claude", claudeConfig())).resolves.toEqual([
        "/usr/local/bin/claude",
        "/opt/homebrew/bin/claude",
      ]);
    });

    it("goes back to the first copy found once the choice is cleared", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: ["/usr/local/bin/claude"],
        chosen: "/usr/local/bin/claude",
      });
      await service.checkAvailability();

      service.setChosenCopy("claude", null);
      await service.refresh();

      expect(storeBackingMap.get("agentCliChoices")).toEqual({});
      const detail = service.getDetails()!.claude!;
      expect(detail.resolvedPath).toBe("/opt/homebrew/bin/claude");
      expect(detail.chosenPath).toBeUndefined();
    });

    it("makes a read right after a choice wait for a check that has seen it", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: ["/usr/local/bin/claude"],
      });
      await service.checkAvailability();

      service.setChosenCopy("claude", "/usr/local/bin/claude");

      // Published before the choice, so it still names the copy that launched then.
      expect(service.getDetails()!.claude?.resolvedPath).toBe("/opt/homebrew/bin/claude");
      const settled = await service.getSettledDetails();
      expect(settled!.claude).toMatchObject({
        resolvedPath: "/usr/local/bin/claude",
        chosenPath: "/usr/local/bin/claude",
      });
    });

    it("never lets a check begun before a choice publish the copy it replaced", async () => {
      await arrange({ onPath: ["/a/claude"], files: ["/chosen/claude"] });
      await service.checkAvailability();
      // The next check would find a different copy on PATH, if it were allowed to say so.
      await arrange({ onPath: ["/b/claude"], files: ["/chosen/claude"] });
      let releasePath!: () => void;
      const heldPath = new Promise<void>((resolve) => {
        releasePath = resolve;
      });
      mockedFindAllOnPath.mockImplementation(async (command) => {
        if (command === "claude") await heldPath;
        return pathFixtureLookup(command);
      });
      const before = service.checkAvailability();

      service.setChosenCopy("claude", "/chosen/claude");
      releasePath();
      await before;

      expect(service.getDetails()!.claude?.resolvedPath).toBe("/a/claude");
      expect((await service.getSettledDetails())!.claude).toMatchObject({
        resolvedPath: "/chosen/claude",
        chosenPath: "/chosen/claude",
      });
    });

    it("never names the replaced copy when no check that saw the choice could publish", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: ["/usr/local/bin/claude"],
      });
      await service.checkAvailability();
      service.setChosenCopy("claude", "/usr/local/bin/claude");
      // Every check is superseded before it publishes (a poller re-checking faster than checks finish).
      const checks = vi.spyOn(service, "checkAvailability").mockResolvedValue({});

      const settled = await service.getSettledDetails();

      expect(checks).toHaveBeenCalledTimes(3);
      expect(settled!.claude).toMatchObject({
        state: "missing",
        resolvedPath: null,
        chosenPath: "/usr/local/bin/claude",
      });
      expect(resolveAgentLaunchBaseCommandFor("claude", settled!.claude, "posix", undefined)).toBe(
        "/usr/local/bin/claude"
      );
      // Agents whose choice didn't change keep what was published.
      expect(settled!.gemini).toEqual(service.getDetails()!.gemini);
    });

    // A view reading the host after a choice must not hear the copy it replaced (#18466).
    // A view already holding the check before the choice must take it too.
    it("publishes the unconfirmed copy under a revision of its own while no check that saw the choice could", async () => {
      await arrange({
        onPath: ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
        files: ["/usr/local/bin/claude"],
      });
      await service.checkAvailability();
      const published = service.getSnapshot()!;
      service.setChosenCopy("claude", "/usr/local/bin/claude");
      vi.spyOn(service, "checkAvailability").mockResolvedValue({});
      vi.mocked(broadcastToRenderer).mockClear();

      const snapshot = await service.getSettledSnapshot();

      expect(snapshot!.revision).toBe(published.revision + 1);
      expect(snapshot!.details.claude).toMatchObject({
        state: "missing",
        chosenPath: "/usr/local/bin/claude",
        unconfirmed: "timeout",
      });
      expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith(
        CHANNELS.CLI_AVAILABILITY_CHANGED,
        snapshot
      );
      // Asked again before anything changed, it is the same publication.
      expect((await service.getSettledSnapshot())!.revision).toBe(snapshot!.revision);
    });

    it("hands views the published check itself once settled", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();

      expect(await service.getSettledSnapshot()).toEqual(service.getSnapshot());
      expect((await service.getSettledSnapshot())!.details).toBe(service.getDetails());
    });

    it("settles at once when no choice is waiting on a check", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      await service.checkAvailability();
      mockedFindAllOnPath.mockClear();

      await service.getSettledDetails();

      expect(mockedFindAllOnPath).not.toHaveBeenCalled();
    });

    it("records a choice per agent, leaving the others alone", () => {
      storeBackingMap.set("agentCliChoices", { codex: "/opt/codex" });

      service.setChosenCopy("claude", "/usr/local/bin/claude");

      expect(storeBackingMap.get("agentCliChoices")).toEqual({
        codex: "/opt/codex",
        claude: "/usr/local/bin/claude",
      });
    });

    it("ignores a stored entry that names no path", async () => {
      await arrange({ onPath: ["/opt/homebrew/bin/claude"] });
      storeBackingMap.set("agentCliChoices", { claude: 42 });

      await service.checkAvailability();

      expect(service.getDetails()!.claude).toMatchObject({
        resolvedPath: "/opt/homebrew/bin/claude",
        via: "which",
      });
      expect(service.getDetails()!.claude?.chosenPath).toBeUndefined();
    });
  });

  describe("plugin-contributed agent commands (issue #10560)", () => {
    it("probes an absolute plugin command path via the filesystem instead of rejecting it", async () => {
      const { registerPluginAgents, clearPluginAgentRegistryForTests } =
        await import("../../../shared/config/pluginAgentRegistry.js");
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);
      const absoluteCommand = "/tmp/daintree-plugins/acme/bin/agent";

      try {
        registerPluginAgents("acme.plugin", [
          {
            id: "acme-agent",
            name: "Acme Agent",
            command: absoluteCommand,
            color: "#3366ff",
            iconId: "terminal",
          },
        ]);

        // Built-in PATH binaries stay missing; only the plugin's absolute file resolves.
        mockedExecFileSync.mockImplementation(() => {
          throw new Error("Command not found");
        });
        mockedAccess.mockImplementation(async (p) => {
          if (String(p) === absoluteCommand) return undefined;
          throw new Error("ENOENT");
        });

        const result = await service.checkAvailability();

        // The absolute path is not rejected by VALID_COMMAND_RE — it is probed and found.
        expect(result["acme-agent"]).toBe("ready");
        expect(service.getDetails()?.["acme-agent"]?.resolvedPath).toBe(absoluteCommand);
      } finally {
        clearPluginAgentRegistryForTests();
      }
    });

    it("reports an absolute plugin command as missing when the file does not exist", async () => {
      const { registerPluginAgents, clearPluginAgentRegistryForTests } =
        await import("../../../shared/config/pluginAgentRegistry.js");
      const { access } = await import("fs/promises");
      const mockedAccess = vi.mocked(access);

      try {
        registerPluginAgents("acme.plugin", [
          {
            id: "acme-agent",
            name: "Acme Agent",
            command: join(homedir(), "plugins", "acme", "bin", "agent"),
            color: "#3366ff",
            iconId: "terminal",
          },
        ]);

        mockedExecFileSync.mockImplementation(() => {
          throw new Error("Command not found");
        });
        mockedAccess.mockRejectedValue(new Error("ENOENT"));

        const result = await service.checkAvailability();

        expect(result["acme-agent"]).toBe("missing");
      } finally {
        clearPluginAgentRegistryForTests();
      }
    });
  });

  describe("discovery metadata a plugin declares (#16468)", () => {
    const AGENT = { color: "#3366ff", iconId: "terminal" };
    const PI = {
      ...AGENT,
      id: "pi",
      name: "Pi",
      command: "pi",
      packages: { npm: "@earendil-works/pi-coding-agent" },
    };
    // The package and the command differ: the name finds the tool's directory,
    // the command finds the launcher inside it.
    const MINI = {
      ...AGENT,
      id: "mini-swe-agent",
      name: "mini-swe-agent",
      command: "mini",
      packages: { pypi: "mini-swe-agent" },
    };
    const originalPlatform = process.platform;
    const savedEnv: Record<string, string | undefined> = {};
    const ENV_NAMES = ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATH"];

    // Through the manifest's own schema, so a field it drops can't pass here.
    const contribute = async (...agents: Record<string, unknown>[]) => {
      const { registerPluginAgents } =
        await import("../../../shared/config/pluginAgentRegistry.js");
      const { AgentContributionSchema } = await import("../../schemas/plugin.js");
      registerPluginAgents(
        "acme.plugin",
        agents.map((agent) => AgentContributionSchema.parse(agent))
      );
    };

    const onlyExisting = async (...existing: string[]) => {
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(async (p) => {
        if (existing.includes(String(p))) return undefined;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
    };

    const answerNpmPrefix = (isNpm: (file: string, args: string[]) => boolean, prefix: string) => {
      mockedExecFile.mockImplementation(((...args: unknown[]) => {
        const [file, fileArgs] = args as [string, string[]];
        const callback = args.find(
          (a): a is (err: unknown, stdout?: string) => void => typeof a === "function"
        );
        if (isNpm(file, fileArgs)) {
          queueMicrotask(() => callback?.(null, `${prefix}\n`));
        } else {
          const err = Object.assign(new Error("not found"), { code: "ENOENT" });
          queueMicrotask(() => callback?.(err));
        }
        return {} as never;
      }) as never);
    };

    const spawned = () =>
      mockedExecFile.mock.calls.map(([file, args]) =>
        [file, ...((args as unknown as string[]) ?? [])].join(" ")
      );

    beforeEach(() => {
      for (const name of ENV_NAMES) savedEnv[name] = process.env[name];
      // Off PATH: every agent misses the PATH layer.
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
    });

    afterEach(async () => {
      const { clearPluginAgentRegistryForTests } =
        await import("../../../shared/config/pluginAgentRegistry.js");
      clearPluginAgentRegistryForTests();
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
      for (const name of ENV_NAMES) {
        if (savedEnv[name] === undefined) delete process.env[name];
        else process.env[name] = savedEnv[name];
      }
    });

    it("finds an npm install under a prefix PATH doesn't reach", async () => {
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      await contribute(PI);
      answerNpmPrefix((file) => file === "npm", "/Users/test/.npm-custom");
      const shim = join("/Users/test/.npm-custom", "bin", "pi");
      await onlyExisting(shim);

      const result = await service.checkAvailability();

      expect(result.pi).toBe("ready");
      expect(service.getDetails()!.pi?.via).toBe("npm-global");
      expect(service.getDetails()!.pi?.resolvedPath).toBe(shim);
    });

    it("finds a Windows npm install through its .cmd shim", async () => {
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      const npmCmd = "C:\\Program Files\\nodejs\\npm.cmd";
      process.env.PATH = "C:\\Program Files\\nodejs";
      virtualWindowsFiles.set({
        [npmCmd]:
          '@ECHO OFF\r\nSETLOCAL\r\n"%~dp0\\node.exe" "%~dp0\\npm-cli.js" %*\r\nCALL :x\r\n',
      });
      await contribute(PI);
      const prefix = "C:\\Users\\test\\AppData\\Roaming\\npm";
      answerNpmPrefix(
        (file, args) =>
          /\\System32\\cmd\.exe$/i.test(file) &&
          args.at(-1)?.toLowerCase().includes(npmCmd.toLowerCase()) === true,
        prefix
      );
      const shim = join(prefix, "pi.cmd");
      await onlyExisting(shim);

      const result = await service.checkAvailability();

      expect(result.pi).toBe("ready");
      expect(service.getDetails()!.pi?.via).toBe("npm-global");
      expect(service.getDetails()!.pi?.resolvedPath).toBe(shim);
    });

    it.each([
      ["uv tool", ".local/share/uv/tools/mini-swe-agent/bin/mini"],
      ["pipx", ".local/share/pipx/venvs/mini-swe-agent/bin/mini"],
      ["legacy pipx", ".local/pipx/venvs/mini-swe-agent/bin/mini"],
    ])("finds a %s install from the package and the command together", async (_name, relative) => {
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      await contribute(MINI);
      const path = join(homedir(), relative);
      await onlyExisting(path);

      const result = await service.checkAvailability();

      expect(result["mini-swe-agent"]).toBe("ready");
      expect(service.getDetails()!["mini-swe-agent"]?.via).toBe("native");
      expect(service.getDetails()!["mini-swe-agent"]?.resolvedPath).toBe(path);
    });

    it.each([
      ["the shared launcher", "C:\\Users\\test\\.local\\bin\\mini.exe"],
      ["pipx", "C:\\Users\\test\\.local\\pipx\\venvs\\mini-swe-agent\\Scripts\\mini.exe"],
    ])("finds a Windows install through %s", async (_name, path) => {
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      process.env.USERPROFILE = "C:\\Users\\test";
      await contribute(MINI);
      await onlyExisting(path);

      const result = await service.checkAvailability();

      expect(result["mini-swe-agent"]).toBe("ready");
      expect(service.getDetails()!["mini-swe-agent"]?.resolvedPath).toBe(path);
    });

    it("finds a declared native path, and a launch starts from it", async () => {
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      await contribute({ ...PI, packages: undefined, nativePaths: ["~/.pi/agent/bin/pi"] });
      const path = join(homedir(), ".pi/agent/bin/pi");
      await onlyExisting(path);

      const result = await service.checkAvailability();

      expect(result.pi).toBe("ready");
      const detail = service.getDetails()!.pi;
      expect(detail?.via).toBe("native");
      expect(detail?.resolvedPath).toBe(path);
      expect(resolveAgentLaunchBaseCommandFor("pi", detail, "posix", "/Users/test")).toContain(
        path
      );
    });

    it("stops at the first hit: native paths, then PyPI's, then npm's", async () => {
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      await contribute({
        ...MINI,
        packages: { npm: "mini-swe-agent", pypi: "mini-swe-agent" },
        nativePaths: ["/opt/mini/bin/mini"],
      });
      answerNpmPrefix((file) => file === "npm", "/Users/test/.npm-custom");
      const native = "/opt/mini/bin/mini";
      const uv = join(homedir(), ".local/share/uv/tools/mini-swe-agent/bin/mini");
      const shim = join("/Users/test/.npm-custom", "bin", "mini");

      for (const [existing, via] of [
        [[native, uv, shim], "native"],
        [[uv, shim], "native"],
        [[shim], "npm-global"],
      ] as const) {
        await onlyExisting(...existing);
        await service.refresh();
        const detail = service.getDetails()!["mini-swe-agent"];
        expect(detail?.resolvedPath).toBe(existing[0]);
        expect(detail?.via).toBe(via);
      }
    });

    it("reports a declared file it can't execute as blocked", async () => {
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      await contribute({ ...MINI, nativePaths: ["/opt/mini/bin/mini"] });
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(async (p) => {
        const code = String(p) === "/opt/mini/bin/mini" ? "EACCES" : "ENOENT";
        throw Object.assign(new Error(code), { code });
      });

      const result = await service.checkAvailability();

      expect(result["mini-swe-agent"]).toBe("blocked");
      expect(service.getDetails()!["mini-swe-agent"]?.blockReason).toBe("permissions");
      expect(service.getDetails()!["mini-swe-agent"]?.via).toBe("native");
    });

    it("reads missing when nothing declared exists, running nothing but npm's prefix read", async () => {
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      await contribute(PI, { ...MINI, nativePaths: ["~/.mini/bin/mini"] });
      answerNpmPrefix((file) => file === "npm", "/Users/test/.npm-custom");
      await onlyExisting();

      const result = await service.checkAvailability();

      expect(result.pi).toBe("missing");
      expect(result["mini-swe-agent"]).toBe("missing");
      // A probe that ran the agent, npx or an install would show up here.
      expect(new Set(spawned())).toEqual(new Set(["npm config get prefix"]));
    });

    it("probes a bundled command directly, never reaching the declared layers", async () => {
      // The manifest refuses this pairing; the registry is handed it directly to
      // show the probe holds the invariant by itself.
      Object.defineProperty(process, "platform", { value: "darwin", writable: true });
      const { registerPluginAgents } =
        await import("../../../shared/config/pluginAgentRegistry.js");
      registerPluginAgents(
        "acme.plugin",
        [
          {
            ...AGENT,
            id: "bundled",
            name: "Bundled",
            command: "./bin/bundled",
            nativePaths: ["~/.bundled/bin/bundled"],
            packages: { pypi: "bundled" },
          },
        ],
        "/tmp/daintree-plugins/acme"
      );
      const bundled = "/tmp/daintree-plugins/acme/bin/bundled";
      const declared = [
        join(homedir(), ".bundled/bin/bundled"),
        join(homedir(), ".local/share/uv/tools/bundled/bin/bundled"),
      ];
      await onlyExisting(bundled, ...declared);

      const result = await service.checkAvailability();

      expect(result.bundled).toBe("ready");
      expect(service.getDetails()!.bundled?.resolvedPath).toBe(bundled);

      const { access } = await import("fs/promises");
      vi.mocked(access).mockClear();
      await onlyExisting(...declared);

      const refreshed = await service.refresh();

      expect(refreshed.bundled).toBe("missing");
      const probed = vi.mocked(access).mock.calls.map(([path]) => String(path));
      expect(probed).toContain(bundled);
      for (const path of declared) expect(probed).not.toContain(path);
    });

    describe("on Windows", () => {
      beforeEach(() => {
        Object.defineProperty(process, "platform", { value: "win32", writable: true });
      });

      afterEach(() => {
        vi.mocked(homedir).mockReturnValue("/Users/test");
      });

      it("expands a ~/ entry against a fully qualified home", async () => {
        vi.mocked(homedir).mockReturnValue("C:\\Users\\test");
        await contribute({ ...PI, packages: undefined, nativePaths: ["~/.pi/bin/pi"] });
        const path = `${join("C:\\Users\\test", ".pi/bin/pi")}.cmd`;
        await onlyExisting(path);

        const result = await service.checkAvailability();

        expect(result.pi).toBe("ready");
        expect(service.getDetails()!.pi?.resolvedPath).toBe(path);
      });

      it("skips a ~/ entry when the home it expands to is relative", async () => {
        vi.mocked(homedir).mockReturnValue("profiles");
        await contribute({ ...PI, packages: undefined, nativePaths: ["~/.pi/bin/pi"] });
        await onlyExisting(`${join("profiles", ".pi/bin/pi")}.cmd`);

        const result = await service.checkAvailability();

        expect(result.pi).toBe("missing");
      });

      it("leaves a /-rooted entry out of the copies it lists", async () => {
        process.env.PATH = "C:\\tools";
        process.env.LOCALAPPDATA = "C:\\Users\\test\\AppData\\Local";
        virtualWindowsFiles.set({ "C:\\tools\\pi.exe": "" });
        const declared = "C:\\Users\\test\\AppData\\Local\\Programs\\pi\\pi.exe";
        await contribute({
          ...PI,
          packages: undefined,
          nativePaths: ["/opt/pi/bin/pi", "%LOCALAPPDATA%\\Programs\\pi\\pi.exe"],
        });
        await onlyExisting("/opt/pi/bin/pi.cmd", declared);
        await service.checkAvailability();

        const copies = await service.findCopies("pi", getEffectiveAgentConfig("pi")!);

        expect(copies.map((copy) => copy.toLowerCase())).toEqual([
          "c:\\tools\\pi.exe",
          declared.toLowerCase(),
        ]);
      });

      it("skips a /-rooted entry, which would land on whichever drive is current", async () => {
        await contribute({ ...PI, packages: undefined, nativePaths: ["/opt/pi/bin/pi"] });
        await onlyExisting("/opt/pi/bin/pi.cmd", "/opt/pi/bin/pi.exe");

        const result = await service.checkAvailability();

        expect(result.pi).toBe("missing");
      });

      it("expands a declared %VAR%\\ root", async () => {
        process.env.LOCALAPPDATA = "C:\\Users\\test\\AppData\\Local";
        await contribute({
          ...PI,
          packages: undefined,
          nativePaths: ["%LOCALAPPDATA%\\Programs\\pi\\pi.exe"],
        });
        const path = "C:\\Users\\test\\AppData\\Local\\Programs\\pi\\pi.exe";
        await onlyExisting(path);

        const result = await service.checkAvailability();

        expect(result.pi).toBe("ready");
        expect(service.getDetails()!.pi?.resolvedPath).toBe(path);
      });

      it.each([
        ["is unset", undefined, "%LOCALAPPDATA%\\Programs\\pi\\pi.exe"],
        ["is relative", "relative\\dir", "relative\\dir\\Programs\\pi\\pi.exe"],
        ["is empty", "", "\\Programs\\pi\\pi.exe"],
      ])("skips an environment root whose variable %s", async (_name, value, expanded) => {
        if (value === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = value;
        await contribute({
          ...PI,
          packages: undefined,
          nativePaths: ["%LOCALAPPDATA%\\Programs\\pi\\pi.exe"],
        });
        await onlyExisting(expanded);

        const result = await service.checkAvailability();

        expect(result.pi).toBe("missing");
      });
    });
  });

  describe("Windows native path probing (#12352)", () => {
    const savedWindowsEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", writable: true });
      vi.mocked(homedir).mockReturnValue("C:\\Users\\test");
      for (const name of ["USERPROFILE", "LOCALAPPDATA"]) {
        savedWindowsEnv[name] = process.env[name];
        delete process.env[name];
      }
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
    });

    afterEach(() => {
      vi.mocked(homedir).mockReturnValue("/Users/test");
      for (const [name, value] of Object.entries(savedWindowsEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    const onlyExisting = async (existingPath: string) => {
      const { access } = await import("fs/promises");
      vi.mocked(access).mockImplementation(async (p) => {
        if (String(p) === existingPath) return undefined;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
    };

    const checkPluginCommand = async (command: string) => {
      const { registerPluginAgents, clearPluginAgentRegistryForTests } =
        await import("../../../shared/config/pluginAgentRegistry.js");
      registerPluginAgents("acme.plugin", [
        { id: "acme-agent", name: "Acme Agent", command, color: "#3366ff", iconId: "terminal" },
      ]);
      try {
        await service.checkAvailability();
        return service.getDetails()?.["acme-agent"];
      } finally {
        clearPluginAgentRegistryForTests();
      }
    };

    it("finds an extensionless native entry through its .exe sibling", async () => {
      const claudeExe = `${join(homedir(), ".local/bin/claude")}.exe`;
      await onlyExisting(claudeExe);

      const result = await service.checkAvailability();

      expect(result.claude).toBe("unauthenticated");
      expect(service.getDetails()!.claude?.via).toBe("native");
      expect(service.getDetails()!.claude?.resolvedPath).toBe(claudeExe);
    });

    it("does not accept an extensionless file as a Windows install", async () => {
      await onlyExisting(join(homedir(), ".local/bin/claude"));

      const result = await service.checkAvailability();

      expect(result.claude).toBe("missing");
    });

    it("probes an entry that already carries .exe as written", async () => {
      process.env.USERPROFILE = "C:\\Users\\test";
      const gooseExe = "C:\\Users\\test\\.local\\bin\\goose.exe";
      await onlyExisting(gooseExe);

      await service.checkAvailability();

      expect(service.getDetails()!.goose?.via).toBe("native");
      expect(service.getDetails()!.goose?.resolvedPath).toBe(gooseExe);
    });

    it("finds Open Interpreter in its PowerShell installer's directory (#15567)", async () => {
      process.env.LOCALAPPDATA = "C:\\Users\\test\\AppData\\Local";
      const installed =
        "C:\\Users\\test\\AppData\\Local\\Programs\\Open Interpreter\\bin\\interpreter.exe";
      await onlyExisting(installed);

      await service.checkAvailability();

      expect(service.getDetails()!.interpreter?.via).toBe("native");
      expect(service.getDetails()!.interpreter?.resolvedPath).toBe(installed);
    });

    it("finds Antigravity in its installers' directory (#15622)", async () => {
      process.env.LOCALAPPDATA = "C:\\Users\\test\\AppData\\Local";
      const installed = "C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe";
      await onlyExisting(installed);

      await service.checkAvailability();

      expect(service.getDetails()!.antigravity?.via).toBe("native");
      expect(service.getDetails()!.antigravity?.resolvedPath).toBe(installed);
    });

    it("never appends a second extension to an entry that already carries one", async () => {
      process.env.USERPROFILE = "C:\\Users\\test";
      await onlyExisting("C:\\Users\\test\\.local\\bin\\goose.exe.cmd");

      const result = await service.checkAvailability();

      expect(result.goose).toBe("missing");
    });

    it.each(["agent.EXE", "agent.ps1"])(
      "probes a plugin command already named %s as written",
      async (fileName) => {
        const command = `/tmp/daintree-plugins/acme/bin/${fileName}`;
        await onlyExisting(command);

        const detail = await checkPluginCommand(command);

        expect(detail?.state).toBe("ready");
        expect(detail?.resolvedPath).toBe(command);
      }
    );

    it.each(["agent", "agent-2.1"])(
      "resolves a plugin command named %s to its launchable sibling",
      async (fileName) => {
        const command = `/tmp/daintree-plugins/acme/bin/${fileName}`;
        await onlyExisting(`${command}.cmd`);

        const detail = await checkPluginCommand(command);

        expect(detail?.state).toBe("ready");
        expect(detail?.resolvedPath).toBe(`${command}.cmd`);
      }
    );

    it("reports the launch candidate that was denied, not the extensionless entry", async () => {
      const { access } = await import("fs/promises");
      const claudeExe = `${join(homedir(), ".local/bin/claude")}.exe`;
      vi.mocked(access).mockImplementation(async (p) => {
        const code = String(p) === claudeExe ? "EACCES" : "ENOENT";
        throw Object.assign(new Error(code), { code });
      });

      await service.checkAvailability();

      expect(service.getDetails()!.claude).toMatchObject({
        state: "blocked",
        via: "native",
        resolvedPath: claudeExe,
      });
    });
  });

  describe("check timeout (#12352)", () => {
    let savedLogOverrides: Record<string, string>;

    beforeEach(() => {
      savedLogOverrides = getLogLevelOverrides();
      setLogLevelOverrides({ "*": "info" });
      logBuffer.clear();
    });

    afterEach(() => {
      vi.useRealTimers();
      setLogLevelOverrides(savedLogOverrides);
      logBuffer.clear();
    });

    // The hung agent's PATH lookup never settles, so its check outlives the
    // batch budget while every other agent settles through microtasks.
    const hangPathLookupFor = (hungCommand: string) => {
      mockedFindAllOnPath.mockImplementation((command) =>
        command === hungCommand ? new Promise<string[]>(() => {}) : pathFixtureLookup(command)
      );
    };

    const timedOutAgentIds = () =>
      logBuffer
        .getFiltered({ sources: ["main:CliAvailabilityService"] })
        .filter((entry) => entry.level === "warn")
        .map(
          (entry) => (entry.context as { pendingAgentIds?: unknown } | undefined)?.pendingAgentIds
        )
        .filter((ids) => ids !== undefined);

    it("keeps agents that finished and logs the ones that did not", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") return Buffer.from("/usr/local/bin/claude\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      hangPathLookupFor("goose");

      vi.useFakeTimers();
      const checkPromise = service.checkAvailability();
      // Comfortably past the batch budget without pinning its exact value.
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await checkPromise;

      const details = service.getDetails()!;
      expect(result.claude).toBe("unauthenticated");
      expect(details.claude?.resolvedPath).toBe("/usr/local/bin/claude");
      expect(result.goose).toBe("missing");
      expect(details.goose?.message).toBeDefined();
      // A real miss carries no timeout message, so the two stay distinguishable.
      expect(details.gemini?.state).toBe("missing");
      expect(details.gemini?.message).toBeUndefined();
      expect(timedOutAgentIds()).toEqual([["goose"]]);
    });

    it("seeds a fresh install's toolbar pins only from a check that finished (#14702)", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") return Buffer.from("/usr/local/bin/claude\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      hangPathLookupFor("goose");

      vi.useFakeTimers();
      const partial = service.checkAvailability();
      await vi.advanceTimersByTimeAsync(60_000);
      await partial;
      // Half an answer would unpin every agent that hadn't replied yet.
      expect(storeBackingMap.has("agentToolbarPins")).toBe(false);
      vi.useRealTimers();

      mockedFindAllOnPath.mockImplementation(pathFixtureLookup);
      await service.refresh();
      const pins = storeBackingMap.get("agentToolbarPins") as Record<string, boolean>;
      expect(pins.claude).toBe(true);
      expect(pins.goose).toBe(false);
    });

    it("leaves an upgraded profile's toolbar pins alone (#14702)", async () => {
      storeBackingMap.set("agentToolbarPins", {});
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") return Buffer.from("/usr/local/bin/claude\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

      await service.checkAvailability();

      expect(storeBackingMap.get("agentToolbarPins")).toEqual({});
    });

    it("carries an agent's previous result forward when its re-check times out", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        const cmd = cmdOf(args);
        if (cmd === "claude") return Buffer.from("/usr/local/bin/claude\n");
        if (cmd === "goose") return Buffer.from("/usr/local/bin/goose\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      await service.checkAvailability();
      const previousGoose = service.getDetails()!.goose;
      expect(previousGoose?.resolvedPath).toBe("/usr/local/bin/goose");
      expect(previousGoose?.message).toBeUndefined();

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") return Buffer.from("/opt/homebrew/bin/claude\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      hangPathLookupFor("goose");

      vi.useFakeTimers();
      const refreshPromise = service.refresh();
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await refreshPromise;

      // Same observation as last time, flagged as not re-confirmed.
      expect(service.getDetails()!.goose).toEqual({
        ...previousGoose,
        message: expect.any(String),
        unconfirmed: "timeout",
      });
      expect(service.getDetails()!.claude).not.toHaveProperty("unconfirmed");
      expect(result.goose).toBe(previousGoose?.state);
      expect(service.getDetails()!.claude?.resolvedPath).toBe("/opt/homebrew/bin/claude");
      expect(timedOutAgentIds()).toEqual([["goose"]]);
    });

    it("keeps a carried agent's own diagnostic instead of the timeout note", async () => {
      // A native install the process may not execute is what gives claude a
      // diagnostic of its own here.
      const { access } = await import("fs/promises");
      const claudeNative = join(homedir(), ".local/bin/claude");
      vi.mocked(access).mockImplementation(async (p) => {
        if (String(p) === claudeNative) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      await service.checkAvailability();
      const blockedClaude = service.getDetails()!.claude;
      expect(blockedClaude?.state).toBe("blocked");
      expect(blockedClaude?.message).toBeDefined();

      hangPathLookupFor("claude");
      vi.useFakeTimers();
      const refreshPromise = service.refresh();
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshPromise;

      // A fresh re-check would rebuild the same blocked detail, so pin that
      // claude really was carried rather than re-probed.
      expect(timedOutAgentIds()).toEqual([["claude"]]);
      expect(service.getDetails()!.claude).toEqual({ ...blockedClaude, unconfirmed: "timeout" });
    });

    it("never offers a timed-out check for reuse", async () => {
      hangPathLookupFor("goose");
      vi.useFakeTimers();
      const checkPromise = service.checkAvailability();
      await vi.advanceTimersByTimeAsync(60_000);
      await checkPromise;

      expect(service.getAvailability()).not.toBeNull();
      expect(service.getFreshAvailability(60 * 60_000)).toBeNull();
    });

    it("isolates an agent whose check throws from the rest of the batch", async () => {
      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") return Buffer.from("/usr/local/bin/claude\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      // Any throw inside one agent's probe ladder stands in here.
      mockedFindAllOnPath.mockImplementation((command) =>
        command === "goose" ? Promise.reject(new Error("EBADF")) : pathFixtureLookup(command)
      );

      const result = await service.checkAvailability();

      expect(result.goose).toBe("missing");
      expect(service.getDetails()!.claude?.resolvedPath).toBe("/usr/local/bin/claude");
      const failedAgentIds = logBuffer
        .getFiltered({ sources: ["main:CliAvailabilityService"] })
        .filter((entry) => entry.level === "error")
        .map((entry) => (entry.context as { agentId?: unknown } | undefined)?.agentId);
      expect(failedAgentIds).toEqual(["goose"]);
    });
  });

  // Every view keeps its own copy of the check (#18466).
  describe("published checks", () => {
    const mockedBroadcast = vi.mocked(broadcastToRenderer);
    const published = () =>
      mockedBroadcast.mock.calls
        .filter((call) => call[0] === CHANNELS.CLI_AVAILABILITY_CHANGED)
        .map((call) => call[1] as CliAvailabilitySnapshot);

    const nothingOnPath = () =>
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });

    it("tells every view when a check publishes a different result, and only then", async () => {
      nothingOnPath();
      await service.checkAvailability();
      expect(published()).toHaveLength(1);

      await service.refresh();
      expect(published()).toHaveLength(1);

      mockedExecFileSync.mockImplementation((_file, args) => {
        if (cmdOf(args) === "claude") return Buffer.from("/usr/local/bin/claude\n");
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      });
      const result = await service.refresh();

      expect(result.claude).not.toBe("missing");
      expect(published()).toHaveLength(2);
      expect(published()[1]).toEqual(service.getSnapshot());
      expect(published()[1]!.availability).toEqual(result);
      // The unchanged check between them still counts, so a view that asked for
      // it can tell the push is newer.
      expect(published().map((snapshot) => snapshot.revision)).toEqual([1, 3]);
      expect(acceptHostPush(CHANNELS.CLI_AVAILABILITY_CHANGED, [published()[1]])).toBe(true);
    });

    it("versions each published check, on the host's clock", async () => {
      nothingOnPath();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        expect(service.getSnapshot()).toBeNull();
        vi.setSystemTime(10_000);
        await service.checkAvailability();
        const first = service.getSnapshot()!;
        expect(first).toMatchObject({ checkedAt: 10_000, details: service.getDetails() });

        vi.setSystemTime(20_000);
        await service.refresh();
        const second = service.getSnapshot()!;
        expect(second.checkedAt).toBe(20_000);
        expect(second.revision).toBe(first.revision + 1);
        expect(second.hostRunId).toBe(first.hostRunId);

        // A restarted host counts again, under a run of its own.
        const restarted = new CliAvailabilityService();
        await restarted.checkAvailability();
        expect(restarted.getSnapshot()!.hostRunId).not.toBe(first.hostRunId);
      } finally {
        vi.useRealTimers();
      }
    });

    // Otherwise a listing reports a probe that threw as a CLI that isn't there.
    it("marks an agent whose probe threw as unconfirmed", async () => {
      nothingOnPath();
      mockedFindAllOnPath.mockImplementation(async (command) => {
        if (command === "claude") throw new Error("lookup failed");
        return pathFixtureLookup(command);
      });

      await service.checkAvailability();

      expect(service.getDetails()!.claude).toMatchObject({
        state: "missing",
        unconfirmed: "error",
      });
      expect(service.getDetails()!.gemini).not.toHaveProperty("unconfirmed");
    });

    /** Holds claude's PATH lookup, which then finds nothing, until released. */
    const holdClaude = () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockedFindAllOnPath.mockClear();
      mockedFindAllOnPath.mockImplementation(async (command) => {
        if (command !== "claude") return pathFixtureLookup(command);
        await held;
        return [];
      });
      const reached = () =>
        vi.waitFor(() =>
          expect(mockedFindAllOnPath.mock.calls.some(([command]) => command === "claude")).toBe(
            true
          )
        );
      return { release, reached };
    };
    const installClaude = () =>
      mockedFindAllOnPath.mockImplementation(async (command) =>
        command === "claude" ? ["/usr/local/bin/claude"] : pathFixtureLookup(command)
      );

    // A poller asking faster than a check finishes kept every check from publishing.
    it("lets a running check publish before a refresh starts its own", async () => {
      nothingOnPath();
      await service.checkAvailability();
      const running = holdClaude();
      const first = service.refresh();
      await running.reached();

      installClaude();
      const second = service.refresh();
      running.release();

      expect((await first).claude).toBe("missing");
      const result = await second;
      expect(result.claude).not.toBe("missing");
      expect(service.getAvailability()).toEqual(result);
      expect(published().at(-1)?.availability).toEqual(result);
    });

    it("reads PATH while the running check drains, so a recheck waits no longer for it", async () => {
      nothingOnPath();
      await service.checkAvailability();
      const running = holdClaude();
      void service.checkAvailability();
      await running.reached();
      vi.mocked(refreshPath).mockClear();

      const refreshing = service.refresh();
      await vi.waitFor(() => expect(refreshPath).toHaveBeenCalledTimes(1));
      running.release();

      await refreshing;
    });

    // An install that adds a directory to PATH lands between the two calls.
    it("reads PATH again for a call that joins once the queued refresh's read has finished", async () => {
      nothingOnPath();
      await service.checkAvailability();
      const running = holdClaude();
      const draining = service.checkAvailability();
      await running.reached();
      const first = service.refresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
      vi.mocked(refreshPath).mockClear();
      let releaseRead!: () => void;
      vi.mocked(refreshPath).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseRead = resolve;
          })
      );

      const second = service.refresh();
      // Joined while that read runs, a third call shares it.
      const third = service.refresh();

      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(refreshPath).toHaveBeenCalledTimes(1);
      const checks = vi.spyOn(service, "checkAvailability");
      running.release();
      await draining;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checks).not.toHaveBeenCalled();

      releaseRead();
      await first;
      expect(checks).toHaveBeenCalledTimes(1);
    });

    // A recheck must never take the check from before its call as its answer.
    it("answers a refresh whose check a copy choice replaced with the choice's own", async () => {
      nothingOnPath();
      await service.checkAvailability();
      const before = service.getAvailability()!;
      const checks: Array<Promise<unknown>> = [];
      const check = service.checkAvailability.bind(service);
      vi.spyOn(service, "checkAvailability").mockImplementation(() => {
        const started = check();
        checks.push(started);
        return started;
      });
      const running = holdClaude();
      const refreshing = service.refresh();
      await running.reached();
      let settled = false;
      void refreshing.then(() => {
        settled = true;
      });

      installClaude();
      let releasePath!: () => void;
      vi.mocked(refreshPath).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releasePath = resolve;
          })
      );
      service.setChosenCopy("gemini", "/opt/gemini/bin/gemini");
      const choiceRefresh = service.refresh();
      running.release();
      await checks[0];
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);

      releasePath();
      const result = await refreshing;

      expect(before.claude).toBe("missing");
      expect(result.claude).not.toBe("missing");
      expect(result).toEqual(await choiceRefresh);
    });

    // Each check it follows may itself be replaced before it publishes.
    it("follows each check a copy choice replaced until one publishes", async () => {
      nothingOnPath();
      await service.checkAvailability();
      let installed = false;
      const gates: Array<() => void> = [];
      mockedFindAllOnPath.mockImplementation(async (command) => {
        if (command !== "claude") return pathFixtureLookup(command);
        await new Promise<void>((resolve) => gates.push(resolve));
        return installed ? ["/usr/local/bin/claude"] : [];
      });
      const check = service.checkAvailability.bind(service);
      let onAnswer: (() => void) | undefined;
      vi.spyOn(service, "checkAvailability").mockImplementation(() => {
        const started = check();
        // Attached first, so it runs before the refresh that asked resumes.
        if (onAnswer) void started.then(onAnswer);
        onAnswer = undefined;
        return started;
      });
      // A check no refresh queued, as a launch's read starts, begins the moment
      // the replaced one answers.
      onAnswer = () => void check();

      const refreshing = service.refresh();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      installed = true;
      service.setChosenCopy("gemini", "/opt/a/gemini");
      gates[0]!();
      await vi.waitFor(() => expect(gates).toHaveLength(2));

      let releasePath!: () => void;
      vi.mocked(refreshPath).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releasePath = resolve;
          })
      );
      service.setChosenCopy("gemini", "/opt/b/gemini");
      const choiceRefresh = service.refresh();
      gates[1]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      releasePath();
      await vi.waitFor(() => expect(gates).toHaveLength(3));
      gates[2]!();

      const result = await refreshing;
      expect(result.claude).not.toBe("missing");
      expect(result).toEqual(await choiceRefresh);
    });

    // Otherwise the view that asked holds a result no other view ever hears.
    it("answers a check a copy choice replaced with the check after the choice", async () => {
      nothingOnPath();
      await service.checkAvailability();
      const running = holdClaude();
      const before = service.checkAvailability();
      await running.reached();

      installClaude();
      service.setChosenCopy("gemini", "/opt/gemini/bin/gemini");
      const after = await service.refresh();
      running.release();

      expect(after.claude).not.toBe("missing");
      expect(await before).toEqual(after);
      expect(service.getAvailability()).toEqual(after);
    });
  });

  describe("getFreshAvailability", () => {
    it("offers a complete check only while it is younger than the reuse window", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const result = await service.checkAvailability();

      expect(service.getFreshAvailability(1_000)).toBe(result);
      vi.setSystemTime(Date.now() + 1_000);
      expect(service.getFreshAvailability(1_000)).toBeNull();
    });

    it("withdraws reuse once the effective agent registry changes", async () => {
      const { setUserRegistry } = await import("../../../shared/config/agentRegistry.js");
      await service.checkAvailability();
      expect(service.getFreshAvailability(60_000)).not.toBeNull();

      try {
        setUserRegistry({
          "fresh-test": {
            id: "fresh-test",
            name: "Fresh Test",
            command: "fresh-test",
            color: "#abcdef",
            iconId: "fresh-test",
            supportsContextInjection: false,
          },
        });
        expect(service.getFreshAvailability(60_000)).toBeNull();
      } finally {
        setUserRegistry({});
      }
    });

    it("offers nothing before the first check or while a refresh is replacing it", async () => {
      expect(service.getFreshAvailability(60_000)).toBeNull();
      await service.checkAvailability();

      const refreshPromise = service.refresh();
      expect(service.getFreshAvailability(60_000)).toBeNull();
      const refreshed = await refreshPromise;
      expect(service.getFreshAvailability(60_000)).toBe(refreshed);
    });
  });
});
