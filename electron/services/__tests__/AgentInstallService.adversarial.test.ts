import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";

const spawnMock = vi.hoisted(() => vi.fn());
const getAgentConfigMock = vi.hoisted(() => vi.fn());

vi.mock("child_process", () => ({ spawn: spawnMock }));
// Windows-path files for the PATH lookup a Windows install makes.
vi.mock("node:fs", async (importOriginal) =>
  (await import("../../utils/__tests__/helpers/virtualWindowsFs.js")).withVirtualWindowsFiles(
    await importOriginal()
  )
);
vi.mock("../../../shared/config/agentRegistry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/config/agentRegistry.js")>();
  return {
    ...actual,
    getAgentConfig: getAgentConfigMock,
  };
});

import {
  isBlockExecutable,
  reserveAgentInstall,
  runAgentInstall,
  runUpdateCommand,
  resetInFlightInstalls,
} from "../AgentInstallService.js";
import { virtualWindowsFiles } from "../../utils/__tests__/helpers/virtualWindowsFs.js";
import { config as antigravityConfig } from "../../../shared/config/agents/antigravity.js";
import { config as claudeConfig } from "../../../shared/config/agents/claude.js";
import { resetWindowsExecutableCache } from "../../utils/windowsExecutable.js";

const NODE_DIR = "C:\\Program Files\\nodejs";
const WINDOWS_APPS = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps";

/** A Windows PATH holding npm's shim and winget, with `.` ahead of them. */
function windowsInstallPath(): void {
  process.env.PATH = `.;${NODE_DIR};${WINDOWS_APPS}`;
  virtualWindowsFiles.set({
    [`${NODE_DIR}\\npm.cmd`]: "",
    [`${WINDOWS_APPS}\\winget.exe`]: "",
  });
}

/** The `.cmd` npm's cmd-shim writes for a global package (here npm itself, after `npm i -g npm`). */
const NPM_CMD_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*',
].join("\r\n");

/** Spawns are made once the asynchronous PATH lookup lands. */
async function spawned(): Promise<void> {
  await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  emitStdout(text: string): void;
  emitStderr(text: string): void;
  emitClose(code: number | null): void;
  emitError(err: Error): void;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.emitStdout = (t: string) => child.stdout.emit("data", Buffer.from(t));
  child.emitStderr = (t: string) => child.stderr.emit("data", Buffer.from(t));
  child.emitClose = (c: number | null) => child.emit("close", c);
  child.emitError = (e: Error) => child.emit("error", e);
  return child;
}

const originalPlatform = process.platform;
function setPlatform(p: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: p });
}

/**
 * Per-case isolation for a describe whose cases may simulate Windows: the
 * platform, PATH, the virtual disk and the PATH-lookup cache all go back after
 * every case, so a synthetic Windows PATH never reaches a later one.
 */
function isolateInstallEnvironment(): void {
  const originalPath = process.env.PATH;

  beforeEach(() => {
    vi.clearAllMocks();
    setPlatform("linux");
    // Each case swaps the whole disk at once; PATH listings must not carry over.
    resetWindowsExecutableCache();
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    virtualWindowsFiles.clear();
  });
}

describe("AgentInstallService adversarial", () => {
  isolateInstallEnvironment();

  describe("runUpdateCommand (#18599)", () => {
    it("runs the command with its own environment on top of an install's", async () => {
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);
      const output: string[] = [];
      const done = runUpdateCommand(
        {
          command: "npm install -g x@latest",
          env: { npm_config_prefix: "/opt/my node" },
        },
        (chunk) => output.push(chunk)
      );
      await spawned();
      child.emitStderr("npm error nope");
      child.emitClose(1);

      await expect(done).resolves.toEqual({ exitCode: 1 });
      expect(output).toEqual(["npm error nope"]);
      const [bin, args, options] = spawnMock.mock.calls[0]!;
      expect(bin).toBe("npm");
      expect(args).toContain("x@latest");
      expect(options).toMatchObject({
        shell: false,
        env: { npm_config_prefix: "/opt/my node", PATH: expect.any(String) },
      });
    });

    it.each(["curl https://x | bash", "sudo npm install -g x"])("refuses %s", async (command) => {
      await expect(runUpdateCommand({ command }, () => {})).rejects.toThrow();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("kills a command that takes too long with all it started, however fast it exits", async () => {
      setPlatform("linux");
      vi.useFakeTimers();
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      try {
        const child = makeFakeChild();
        Object.assign(child, { pid: 4321 });
        spawnMock.mockReturnValue(child);
        let result: unknown;
        void runUpdateCommand({ command: "brew upgrade x" }, () => {}).then((r) => (result = r));
        kill.mockImplementation((_pid, signal) => {
          // The command goes at once; whatever it started is still there.
          if (signal === "SIGTERM") {
            child.emit("exit", 0, null);
            child.emitClose(0);
          }
          return true;
        });
        await vi.advanceTimersByTimeAsync(15 * 60_000 + 4_000);
        expect(kill.mock.calls).toEqual([[-4321, "SIGTERM"]]);
        expect(result).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(kill.mock.calls.at(-1)).toEqual([-4321, "SIGKILL"]);
        expect(result).toEqual({ exitCode: null });
      } finally {
        kill.mockRestore();
        vi.useRealTimers();
        setPlatform(originalPlatform);
      }
    });

    it("shares one slot per agent with installs", () => {
      const release = reserveAgentInstall("claude");
      expect(release).not.toBeNull();
      expect(reserveAgentInstall("claude")).toBeNull();
      const other = reserveAgentInstall("codex");
      expect(other).not.toBeNull();
      other!();
      release!();
      const again = reserveAgentInstall("claude");
      expect(again).not.toBeNull();
      again!();
    });
  });

  describe("isBlockExecutable — manual-only detection", () => {
    it("rejects piped shell installs (curl | bash)", () => {
      expect(isBlockExecutable({ commands: ["curl https://example.com/install.sh | bash"] })).toBe(
        false
      );
    });

    it("rejects piped powershell-to-iex", () => {
      expect(isBlockExecutable({ commands: ['powershell -Command "irm https://x | iex"'] })).toBe(
        false
      );
    });

    it("rejects piped zsh", () => {
      expect(isBlockExecutable({ commands: ["curl https://a | zsh"] })).toBe(false);
    });

    it("rejects piped sudo bash", () => {
      expect(isBlockExecutable({ commands: ["curl https://x | sudo bash"] })).toBe(false);
    });

    it("rejects piped sudo sh", () => {
      expect(isBlockExecutable({ commands: ["wget https://x | sudo sh"] })).toBe(false);
    });

    it("rejects piped pwsh (PowerShell Core)", () => {
      expect(isBlockExecutable({ commands: ["irm https://x | pwsh"] })).toBe(false);
    });

    it("rejects piped IEX (uppercase)", () => {
      expect(isBlockExecutable({ commands: ["irm https://x | IEX"] })).toBe(false);
    });

    it("rejects piped Invoke-Expression (long form)", () => {
      expect(isBlockExecutable({ commands: ["irm https://x | Invoke-Expression"] })).toBe(false);
    });

    // Spawned without a shell, `echo` would get `|`, `grep` and `bar` as
    // arguments: the pipe never connects anything, so no button.
    it("rejects a pipe between two programs, which nothing would connect", () => {
      expect(isBlockExecutable({ commands: ["echo foo | grep bar"] })).toBe(false);
    });

    it("rejects an && chain, which would reach the first program as arguments", () => {
      expect(
        isBlockExecutable({
          commands: ["curl -fsSL https://x/install.cmd -o install.cmd && install.cmd"],
        })
      ).toBe(false);
    });

    it("accepts plain package-manager installs", () => {
      expect(isBlockExecutable({ commands: ["npm install -g foo"] })).toBe(true);
    });

    it("returns false for an empty command list", () => {
      expect(isBlockExecutable({ commands: [] })).toBe(false);
    });

    it("rejects the whole block if any command is manual-only", () => {
      expect(
        isBlockExecutable({
          commands: ["npm install -g foo", "curl https://x | bash"],
        })
      ).toBe(false);
    });
  });

  // Every documented installer needs a shell: a pipe into `bash` or `iex`, or
  // cmd.exe's `&&` chain. None may reach spawn as a whitespace-split argv.
  describe("Antigravity installers (#15622)", () => {
    const cases = (
      [
        ["darwin", "macos"],
        ["linux", "linux"],
        ["win32", "windows"],
      ] as const
    ).flatMap(([platform, os]) =>
      (antigravityConfig.install?.byOs?.[os] ?? []).map(
        (block, methodIndex) => [platform, block.label ?? "", methodIndex, block] as const
      )
    );

    it("covers every OS", () => {
      expect(new Set(cases.map(([platform]) => platform))).toEqual(
        new Set(["darwin", "linux", "win32"])
      );
    });

    it.each(cases)(
      "%s %s is copy-only and never spawns",
      async (platform, _label, methodIndex, block) => {
        expect(isBlockExecutable(block)).toBe(false);
        setPlatform(platform);
        getAgentConfigMock.mockReturnValue(antigravityConfig);

        const result = await runAgentInstall(
          { agentId: "antigravity", jobId: "j1", methodIndex },
          vi.fn()
        );

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/requires manual execution/);
        expect(spawnMock).not.toHaveBeenCalled();
      }
    );
  });

  // The native installer is a pipe into a shell and stays copy-only; Homebrew's
  // cask and WinGet are plain programs with arguments, so they may run here.
  describe("Claude installers (#16375)", () => {
    const platforms = [
      ["darwin", "macos"],
      ["linux", "linux"],
      ["win32", "windows"],
    ] as const;
    // Identified by where it is fetched from, not by the syntax that keeps it
    // copy-only: rewriting it into a form that runs here must fail these cases.
    const isNative = (command: string) => /\bhttps:\/\/claude\.ai\/install\./.test(command);
    const methods = platforms.flatMap(([platform, os]) =>
      (claudeConfig.install?.byOs?.[os] ?? []).map(
        (block, methodIndex) => [platform, block.label ?? "", methodIndex, block] as const
      )
    );
    const nativeMethods = methods.filter(([, , , block]) => block.commands?.some(isNative));
    const methodRunning = (os: "macos" | "windows", program: string) => {
      const blocks = claudeConfig.install?.byOs?.[os] ?? [];
      const methodIndex = blocks.findIndex((block) =>
        block.commands?.every((command) => command.trim().split(/\s+/)[0] === program)
      );
      expect(methodIndex, `${os} has a ${program} method`).toBeGreaterThanOrEqual(0);
      return {
        methodIndex,
        argv: blocks[methodIndex]!.commands![0]!.trim().split(/\s+/).slice(1),
      };
    };

    it("covers the native installer on every OS", () => {
      expect(new Set(nativeMethods.map(([platform]) => platform))).toEqual(
        new Set(["darwin", "linux", "win32"])
      );
    });

    it.each(nativeMethods)(
      "%s %s is copy-only and never spawns",
      async (platform, _label, methodIndex, block) => {
        expect(isBlockExecutable(block)).toBe(false);
        setPlatform(platform);
        getAgentConfigMock.mockReturnValue(claudeConfig);

        const result = await runAgentInstall(
          { agentId: "claude", jobId: "j1", methodIndex },
          vi.fn()
        );

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/requires manual execution/);
        expect(spawnMock).not.toHaveBeenCalled();
      }
    );

    it("runs the Homebrew cask install without a shell", async () => {
      setPlatform("darwin");
      getAgentConfigMock.mockReturnValue(claudeConfig);
      const { methodIndex, argv } = methodRunning("macos", "brew");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "claude", jobId: "j1", methodIndex }, vi.fn());
      await spawned();
      child.emitClose(0);

      expect((await pending).success).toBe(true);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls[0]?.[0]).toBe("brew");
      expect(spawnMock.mock.calls[0]?.[1]).toEqual(argv);
      expect(spawnMock.mock.calls[0]?.[2]).toMatchObject({ shell: false });
    });

    it("runs the WinGet install by absolute path with its agreement flags", async () => {
      setPlatform("win32");
      windowsInstallPath();
      getAgentConfigMock.mockReturnValue(claudeConfig);
      const { methodIndex, argv } = methodRunning("windows", "winget");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "claude", jobId: "j1", methodIndex }, vi.fn());
      await spawned();
      child.emitClose(0);

      expect((await pending).success).toBe(true);
      expect(spawnMock.mock.calls[0]?.[0]).toBe(`${WINDOWS_APPS}\\winget.exe`);
      expect(spawnMock.mock.calls[0]?.[1]).toEqual(argv);
      expect(spawnMock.mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining(["--accept-source-agreements", "--accept-package-agreements"])
      );
      expect(spawnMock.mock.calls[0]?.[2]).toMatchObject({ shell: false });
    });
  });

  describe("runAgentInstall", () => {
    it("short-circuits before spawn when the agent is unknown", async () => {
      getAgentConfigMock.mockReturnValue(undefined);

      const result = await runAgentInstall({ agentId: "ghost", jobId: "j1" }, vi.fn());

      expect(result).toEqual({
        success: false,
        exitCode: null,
        error: "Unknown agent: ghost",
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("OS-specific block wins over generic and falls back to index 0 when methodIndex is out of range", async () => {
      setPlatform("darwin");
      getAgentConfigMock.mockReturnValue({
        install: {
          byOs: {
            macos: [{ commands: ["brew install foo"] }],
            generic: [{ commands: ["wget foo"] }],
          },
        },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);
      const onProgress = vi.fn();
      const pending = runAgentInstall({ agentId: "a", jobId: "j1", methodIndex: 99 }, onProgress);
      child.emitClose(0);
      const result = await pending;

      expect(result.success).toBe(true);
      expect(spawnMock).toHaveBeenCalledWith(
        "brew",
        expect.arrayContaining(["install", "foo"]),
        expect.any(Object)
      );
      expect(spawnMock.mock.calls.some(([bin]) => bin === "wget")).toBe(false);
    });

    it("Windows npm installs run npm.cmd from PATH through cmd.exe, with flags and CI env", async () => {
      setPlatform("win32");
      windowsInstallPath();
      getAgentConfigMock.mockReturnValue({
        install: {
          byOs: { windows: [{ commands: ["npm install -g @scope/foo"] }] },
        },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
      await spawned();
      child.emitClose(0);
      await pending;

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [bin, args, opts] = spawnMock.mock.calls[0] as [
        string,
        string[],
        {
          shell: boolean;
          env: Record<string, string>;
          windowsHide?: boolean;
          windowsVerbatimArguments?: boolean;
        },
      ];
      // The in-box cmd.exe by absolute path, never a bare `npm` or `cmd.exe`.
      expect(bin).toMatch(/^[A-Za-z]:\\.*\\System32\\cmd\.exe$/i);
      expect(args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"]);
      const line = args[4]!;
      // The batch path reaches cmd.exe in a variable it expands once, as text.
      expect(line.startsWith(`""%DAINTREE_INSTALL_BATCH_FILE%" install -g @scope/foo `)).toBe(true);
      expect(opts.env.DAINTREE_INSTALL_BATCH_FILE).toBe(`${NODE_DIR}\\npm.cmd`);
      for (const flag of [
        "--loglevel=error",
        "--no-progress",
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
      ]) {
        expect(line).toContain(` ${flag}`);
      }
      // --silent would swallow npm's own error report, the only stderr the
      // install step shows when the command fails.
      expect(line).not.toContain("--silent");
      expect(opts.shell).toBe(false);
      expect(opts.windowsVerbatimArguments).toBe(true);
      expect(opts.windowsHide).toBe(true);
      expect(opts.env.CI).toBe("1");
      expect(opts.env.NO_UPDATE_NOTIFIER).toBe("1");
    });

    it("Windows installs never start a program PATH does not hold", async () => {
      // `.` comes first on this PATH; a same-named file there must not run.
      setPlatform("win32");
      process.env.PATH = `.;${NODE_DIR}`;
      virtualWindowsFiles.set({});
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { windows: [{ commands: ["npm install -g foo"] }] } },
      });
      const onProgress = vi.fn();

      const result = await runAgentInstall({ agentId: "a", jobId: "j1" }, onProgress);

      expect(spawnMock).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(onProgress).toHaveBeenCalledWith({
        jobId: "j1",
        chunk: "spawn npm ENOENT\n",
        stream: "stderr",
      });
    });

    it("Windows installs an npm shim under a path holding & by Node and its script, no cmd.exe", async () => {
      // A profile such as C:\\Users\\Jane & John: the resolved shim path holds
      // characters cmd.exe reads as syntax, so the shim is unwrapped instead.
      setPlatform("win32");
      const npmDir = "C:\\Users\\Jane & John\\AppData\\Roaming\\npm";
      const npmCli = `${npmDir}\\node_modules\\npm\\bin\\npm-cli.js`;
      process.env.PATH = `.;${npmDir};${NODE_DIR}`;
      virtualWindowsFiles.set({
        [`${npmDir}\\npm.cmd`]: NPM_CMD_SHIM,
        [npmCli]: "",
        [`${NODE_DIR}\\node.exe`]: "",
      });
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { windows: [{ commands: ["npm install -g @scope/foo"] }] } },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
      await spawned();
      child.emitClose(0);
      const result = await pending;

      expect(result.success).toBe(true);
      const [bin, args, opts] = spawnMock.mock.calls[0] as [
        string,
        string[],
        { shell: boolean; windowsVerbatimArguments?: boolean },
      ];
      expect(bin).toBe(`${NODE_DIR}\\node.exe`);
      expect(args.slice(0, 4)).toEqual([npmCli, "install", "-g", "@scope/foo"]);
      expect(args).toContain("--no-audit");
      expect(opts.shell).toBe(false);
      expect(opts.windowsVerbatimArguments).toBeUndefined();
    });

    it("Windows runs a batch file it cannot unwrap from a path holding & through cmd.exe", async () => {
      // Node's own npm.cmd under an nvm-for-Windows root in the profile.
      setPlatform("win32");
      const nodeDir = "C:\\Users\\Jane & John\\AppData\\Roaming\\nvm\\v22.11.0";
      process.env.PATH = nodeDir;
      virtualWindowsFiles.set({
        [`${nodeDir}\\npm.cmd`]:
          '@ECHO OFF\r\nSETLOCAL\r\nSET "NODE_EXE=%~dp0\\node.exe"\r\n"%NODE_EXE%" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
        [`${nodeDir}\\node.exe`]: "",
      });
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { windows: [{ commands: ["npm install -g @scope/foo"] }] } },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
      await spawned();
      child.emitClose(0);
      expect((await pending).success).toBe(true);

      const [bin, args, opts] = spawnMock.mock.calls[0] as [
        string,
        string[],
        { env: Record<string, string>; windowsVerbatimArguments?: boolean },
      ];
      expect(bin).toMatch(/^[A-Za-z]:\\.*\\System32\\cmd\.exe$/i);
      expect(args[4]).toMatch(/^""%DAINTREE_INSTALL_BATCH_FILE%" install -g @scope\/foo /);
      expect(args.join(" ")).not.toContain("&");
      expect(opts.env.DAINTREE_INSTALL_BATCH_FILE).toBe(`${nodeDir}\\npm.cmd`);
      expect(opts.windowsVerbatimArguments).toBe(true);
    });

    it("Windows refuses to hand cmd.exe an argument it would read as syntax", async () => {
      setPlatform("win32");
      windowsInstallPath();
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { windows: [{ commands: ["npm install -g foo&calc"] }] } },
      });

      const result = await runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());

      expect(spawnMock).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });

    it("forwards progress events with correct stream + jobId across multiple commands in order", async () => {
      getAgentConfigMock.mockReturnValue({
        install: {
          byOs: {
            linux: [{ commands: ["echo cmd1", "echo cmd2"] }],
          },
        },
      });
      const children: FakeChild[] = [makeFakeChild(), makeFakeChild()];
      let n = 0;
      spawnMock.mockImplementation(() => children[n++]);
      const onProgress = vi.fn();

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, onProgress);
      children[0].emitStdout("a");
      children[0].emitStderr("b");
      children[0].emitClose(0);
      await Promise.resolve();
      children[1].emitStdout("c");
      children[1].emitClose(0);
      const result = await pending;

      expect(result.success).toBe(true);
      expect(onProgress.mock.calls.map((c) => c[0])).toEqual([
        { jobId: "j1", chunk: "a", stream: "stdout" },
        { jobId: "j1", chunk: "b", stream: "stderr" },
        { jobId: "j1", chunk: "c", stream: "stdout" },
      ]);
    });

    it("child 'error' emits stderr progress and returns exitCode 1 without hanging", async () => {
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { linux: [{ commands: ["nope"] }] } },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);
      const onProgress = vi.fn();

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, onProgress);
      child.emitError(new Error("spawn ENOENT"));
      const result = await pending;

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(onProgress).toHaveBeenCalledWith({
        jobId: "j1",
        chunk: "spawn ENOENT\n",
        stream: "stderr",
      });
      expect(result.error).toContain("nope");
    });

    it("first non-zero command aborts the remaining commands", async () => {
      getAgentConfigMock.mockReturnValue({
        install: {
          byOs: { linux: [{ commands: ["cmd1", "cmd2"] }] },
        },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
      child.emitClose(2);
      const result = await pending;

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(2);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(result.error).toContain("cmd1");
    });

    it("empty commands array in the chosen block returns a stable descriptive error", async () => {
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { linux: [{ commands: [] }] } },
      });

      const result = await runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());

      expect(result).toEqual({
        success: false,
        exitCode: null,
        error: expect.stringMatching(/manual execution|No commands/),
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("missing install blocks entirely returns a stable descriptive error", async () => {
      getAgentConfigMock.mockReturnValue({ install: { byOs: {} } });

      const result = await runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());

      expect(result.success).toBe(false);
      expect(result.error).toContain("No install blocks");
    });

    describe("env sandboxing and secret scrubbing (issue #6247)", () => {
      const originalEnv = process.env;

      afterEach(() => {
        process.env = originalEnv;
      });

      it("does not pass ANTHROPIC_API_KEY or GITHUB_TOKEN into the spawned child env", async () => {
        process.env = {
          ...originalEnv,
          ANTHROPIC_API_KEY: "sk-ant-x",
          GITHUB_TOKEN: "ghp_x",
          OPENAI_API_KEY: "sk-x",
          PATH: process.env.PATH ?? "/usr/bin",
          HOME: process.env.HOME ?? "/home/u",
        } as NodeJS.ProcessEnv;

        getAgentConfigMock.mockReturnValue({
          install: { byOs: { linux: [{ commands: ["npm install -g foo"] }] } },
        });
        const child = makeFakeChild();
        spawnMock.mockReturnValue(child);

        const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
        child.emitClose(0);
        await pending;

        const opts = spawnMock.mock.calls[0][2] as { env: Record<string, string> };
        expect(opts.env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(opts.env.GITHUB_TOKEN).toBeUndefined();
        expect(opts.env.OPENAI_API_KEY).toBeUndefined();
        expect(opts.env.CI).toBe("1");
        expect(opts.env.NO_UPDATE_NOTIFIER).toBe("1");
      });

      it("preserves proxy and version-manager vars needed for installs", async () => {
        process.env = {
          ...originalEnv,
          PATH: process.env.PATH ?? "/usr/bin",
          HOME: process.env.HOME ?? "/home/u",
          HTTPS_PROXY: "http://proxy:8080",
          NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
          NVM_DIR: "/home/u/.nvm",
        } as NodeJS.ProcessEnv;

        getAgentConfigMock.mockReturnValue({
          install: { byOs: { linux: [{ commands: ["npm install -g foo"] }] } },
        });
        const child = makeFakeChild();
        spawnMock.mockReturnValue(child);

        const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
        child.emitClose(0);
        await pending;

        const opts = spawnMock.mock.calls[0][2] as { env: Record<string, string> };
        expect(opts.env.HTTPS_PROXY).toBe("http://proxy:8080");
        expect(opts.env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/corp-ca.pem");
        expect(opts.env.NVM_DIR).toBe("/home/u/.nvm");
      });

      it("scrubs secrets from spawn-error messages emitted via the 'error' event", async () => {
        getAgentConfigMock.mockReturnValue({
          install: { byOs: { linux: [{ commands: ["nope"] }] } },
        });
        const child = makeFakeChild();
        spawnMock.mockReturnValue(child);
        const onProgress = vi.fn();

        const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, onProgress);
        const leakingKey = "sk-ant-" + "A".repeat(95);
        child.emitError(new Error(`spawn failed for env=${leakingKey}`));
        await pending;

        const errorEvent = onProgress.mock.calls
          .map(([e]) => e as { stream: string; chunk: string })
          .find((e) => e.stream === "stderr" && e.chunk.includes("spawn failed"));
        expect(errorEvent).toBeDefined();
        expect(errorEvent!.chunk).not.toContain(leakingKey);
        expect(errorEvent!.chunk).toContain("[REDACTED]");
      });

      it("scrubs secrets from streamed stdout chunks at the emit boundary", async () => {
        getAgentConfigMock.mockReturnValue({
          install: { byOs: { linux: [{ commands: ["npm install -g foo"] }] } },
        });
        const child = makeFakeChild();
        spawnMock.mockReturnValue(child);
        const onProgress = vi.fn();

        const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, onProgress);
        const leakingKey = "sk-ant-" + "A".repeat(95);
        child.emitStdout(`npm warn deprecated\nleak ${leakingKey} trailing\n`);
        child.emitStderr(`auth failure ghp_${"B".repeat(40)}\n`);
        child.emitClose(0);
        await pending;

        const stdoutEvents = onProgress.mock.calls
          .map(([e]) => e as { stream: string; chunk: string })
          .filter((e) => e.stream === "stdout");
        const stderrEvents = onProgress.mock.calls
          .map(([e]) => e as { stream: string; chunk: string })
          .filter((e) => e.stream === "stderr");

        for (const ev of stdoutEvents) {
          expect(ev.chunk).not.toContain(leakingKey);
        }
        expect(stdoutEvents.some((e) => e.chunk.includes("[REDACTED]"))).toBe(true);
        for (const ev of stderrEvents) {
          expect(ev.chunk).not.toMatch(/ghp_[A-Z]{40}/);
        }
        expect(stderrEvents.some((e) => e.chunk.includes("[REDACTED]"))).toBe(true);
      });
    });

    it("finalize is idempotent — close after error does not emit a second result", async () => {
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { linux: [{ commands: ["cmd1"] }] } },
      });
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const pending = runAgentInstall({ agentId: "a", jobId: "j1" }, vi.fn());
      child.emitError(new Error("boom"));
      child.emitClose(0);
      const result = await pending;

      expect(result.exitCode).toBe(1);
      expect(result.success).toBe(false);
    });
  });
});

describe("AgentInstallService — elevation and prerequisite targets (#11763)", () => {
  isolateInstallEnvironment();

  describe("sudo gate", () => {
    it("refuses a bare sudo command", () => {
      // No pipe, so the pipe-to-shell regex never saw it: spawning this with
      // piped stdio hangs on a password prompt the user cannot see.
      expect(isBlockExecutable({ commands: ["sudo apt-get install git"] })).toBe(false);
    });

    it("refuses a block where only a later command needs sudo", () => {
      expect(isBlockExecutable({ commands: ["mkdir -p /tmp/x", "sudo apt-get install gh"] })).toBe(
        false
      );
    });

    it("refuses sudo regardless of leading whitespace or case", () => {
      expect(isBlockExecutable({ commands: ["   sudo apt-get install git"] })).toBe(false);
      expect(isBlockExecutable({ commands: ["SUDO apt-get install git"] })).toBe(false);
    });

    it("allows a command that merely mentions sudo later in the line", () => {
      expect(isBlockExecutable({ commands: ["echo run sudo yourself"] })).toBe(true);
    });

    it("allows sudoedit and other commands with a sudo prefix in the name", () => {
      expect(isBlockExecutable({ commands: ["sudoku --solve"] })).toBe(true);
    });

    it("never spawns for a sudo block", async () => {
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { linux: [{ commands: ["sudo apt-get install gh"] }] } },
      });

      const result = await runAgentInstall({ agentId: "gh", jobId: "j-sudo" }, vi.fn());

      expect(result.success).toBe(false);
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  describe("prerequisite install targets", () => {
    it("rejects an unknown prerequisite without spawning", async () => {
      const result = await runAgentInstall(
        { prerequisiteTool: "definitely-not-a-tool", jobId: "j2" },
        vi.fn()
      );

      expect(result.success).toBe(false);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("resolves commands from the baseline spec, not from the caller", async () => {
      setPlatform("darwin");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const promise = runAgentInstall({ prerequisiteTool: "git", jobId: "j3" }, vi.fn());
      await Promise.resolve();
      child.emitClose(0);
      const result = await promise;

      expect(result.success).toBe(true);
      // The renderer named a tool; main chose the binary and its arguments.
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls[0]?.[0]).toBe("brew");
    });

    it("refuses the Linux git block because it needs sudo", async () => {
      setPlatform("linux");

      const result = await runAgentInstall({ prerequisiteTool: "git", jobId: "j4" }, vi.fn());

      expect(result.success).toBe(false);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("does not consult the agent registry for a prerequisite target", async () => {
      setPlatform("darwin");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const promise = runAgentInstall({ prerequisiteTool: "git", jobId: "j5" }, vi.fn());
      await Promise.resolve();
      child.emitClose(0);
      await promise;

      expect(getAgentConfigMock).not.toHaveBeenCalled();
    });

    it("selects the Command Line Tools block by methodIndex on macOS", async () => {
      setPlatform("darwin");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const promise = runAgentInstall(
        { prerequisiteTool: "git", methodIndex: 1, jobId: "j6" },
        vi.fn()
      );
      await Promise.resolve();
      child.emitClose(0);
      await promise;

      expect(spawnMock.mock.calls[0]?.[0]).toBe("xcode-select");
    });
  });

  describe("install method validation", () => {
    it.each([99, -1, 1.5, NaN])(
      "rejects out-of-range prerequisite method %s without spawning",
      async (methodIndex) => {
        setPlatform("darwin");

        const result = await runAgentInstall(
          { prerequisiteTool: "git", methodIndex, jobId: "j-idx" },
          vi.fn()
        );

        // Block 0 is `brew install git` and block 1 hands off to Apple's
        // installer — silently substituting one for the other would run an
        // install the caller never asked for.
        expect(result.success).toBe(false);
        expect(spawnMock).not.toHaveBeenCalled();
      }
    );
  });

  describe("concurrent installs", () => {
    beforeEach(() => {
      resetInFlightInstalls();
    });

    it("refuses a second install of the same target while one is running", async () => {
      // Each project view is its own WebContentsView with its own store, so the
      // renderer-side guard cannot see an install started in another view.
      setPlatform("darwin");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const first = runAgentInstall({ prerequisiteTool: "git", jobId: "job-a" }, vi.fn());
      await Promise.resolve();
      const second = await runAgentInstall({ prerequisiteTool: "git", jobId: "job-b" }, vi.fn());

      expect(second.success).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      child.emitClose(0);
      expect((await first).success).toBe(true);
    });

    it("releases the target once the install settles", async () => {
      setPlatform("darwin");
      const first = makeFakeChild();
      spawnMock.mockReturnValue(first);

      const failed = runAgentInstall({ prerequisiteTool: "git", jobId: "job-a" }, vi.fn());
      await Promise.resolve();
      first.emitClose(1);
      expect((await failed).success).toBe(false);

      const second = makeFakeChild();
      spawnMock.mockReturnValue(second);
      const retry = runAgentInstall({ prerequisiteTool: "git", jobId: "job-b" }, vi.fn());
      await Promise.resolve();
      second.emitClose(0);

      expect((await retry).success).toBe(true);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it("does not block a different target", async () => {
      setPlatform("darwin");
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);
      getAgentConfigMock.mockReturnValue({
        install: { byOs: { macos: [{ commands: ["brew install foo"] }] } },
      });

      const gitInstall = runAgentInstall({ prerequisiteTool: "git", jobId: "job-a" }, vi.fn());
      await Promise.resolve();
      const agentInstall = runAgentInstall({ agentId: "foo", jobId: "job-b" }, vi.fn());
      await Promise.resolve();

      expect(spawnMock).toHaveBeenCalledTimes(2);
      child.emitClose(0);
      await gitInstall;
      await agentInstall;
    });
  });

  describe("windows git command", () => {
    it("passes the agreement flags winget needs under piped stdio", async () => {
      setPlatform("win32");
      windowsInstallPath();
      const child = makeFakeChild();
      spawnMock.mockReturnValue(child);

      const promise = runAgentInstall({ prerequisiteTool: "git", jobId: "j7" }, vi.fn());
      await spawned();
      child.emitClose(0);
      await promise;

      const args = spawnMock.mock.calls[0]?.[1] as string[];
      // An .exe from PATH starts directly, by absolute path.
      expect(spawnMock.mock.calls[0]?.[0]).toBe(`${WINDOWS_APPS}\\winget.exe`);
      expect(args).toContain("--accept-source-agreements");
      expect(args).toContain("--accept-package-agreements");
    });
  });
});
