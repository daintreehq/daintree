import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import {
  checkIgnoredPaths,
  listDirectoriesHoldingTrackedPaths,
  listIgnoredDirectories,
  listUntrackedMatchingPatternFile,
} from "../gitCheckIgnore.js";
import { GIT_BLOCK_TIMEOUT_MS } from "../hardenedGit.js";
import { resolveExecutableForSpawn } from "../windowsExecutable.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

/** Where git resolves on a (simulated) Windows host; the host's real PATH is never searched. */
const { WINDOWS_GIT } = vi.hoisted(() => ({ WINDOWS_GIT: "C:\\Program Files\\Git\\cmd\\git.exe" }));

vi.mock("../windowsExecutable.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../windowsExecutable.js")>()),
  resolveExecutableForSpawn: vi.fn(async (name: string, _env?: unknown, platform?: string) =>
    platform === "win32" ? WINDOWS_GIT : name
  ),
}));

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
}

function createChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter() as FakeChild["stdin"];
  stdin.end = vi.fn();
  child.stdin = stdin;
  child.kill = vi.fn();
  return child;
}

/** Install a child the next `spawn` returns, and hand it back for driving. */
function nextChild(): FakeChild {
  const child = createChild();
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  return child;
}

/**
 * Wait for git's spawn. On Windows (the host's, unless a case names a platform)
 * it follows an asynchronous PATH lookup, so a case drives the child only after
 * this.
 */
async function spawned(): Promise<void> {
  for (let tick = 0; tick < 20 && vi.mocked(spawn).mock.calls.length === 0; tick++) {
    await Promise.resolve();
  }
  expect(spawn).toHaveBeenCalledTimes(1);
}

function spawnArgs(): string[] {
  return vi.mocked(spawn).mock.calls[0][1] as string[];
}

describe("checkIgnoredPaths", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("returns an empty set without spawning for an empty path list", async () => {
    await expect(checkIgnoredPaths("/repo", [])).resolves.toEqual(new Set());
    expect(spawn).not.toHaveBeenCalled();
  });

  it("feeds paths over NUL-terminated stdin and keeps argv constant-size", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log", "sub/b.log"]);
    await spawned();
    child.stdout.emit("data", Buffer.from("a.log\0sub/b.log\0"));
    child.emit("close", 0, null);

    await expect(promise).resolves.toEqual(new Set(["a.log", "sub/b.log"]));
    // The whole point of --stdin: simple-git's argv-based checkIgnoreTask
    // blows past ARG_MAX on a large burst (#10234).
    expect(child.stdin.end).toHaveBeenCalledWith("a.log\0sub/b.log\0");
    const args = spawnArgs();
    expect(args.slice(-3)).toEqual(["check-ignore", "--stdin", "-z"]);
    // No path may reach argv at all — argv stays the fixed hardened prefix
    // plus the subcommand, whatever the burst size.
    expect(args).not.toContain("a.log");
    expect(args).not.toContain("sub/b.log");
  });

  it("spawns with the hardened config and env", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"], { platform: "linux" });
    await spawned();
    child.emit("close", 1, null);
    await promise;

    const args = spawnArgs();
    expect(args.filter((a) => a === "-c").length).toBeGreaterThan(0);
    expect(args.some((a) => a.startsWith("core.fsmonitor="))).toBe(true);
    const options = vi.mocked(spawn).mock.calls[0][2] as {
      cwd: string;
      env: NodeJS.ProcessEnv;
      windowsHide: boolean;
    };
    expect(options.cwd).toBe("/repo");
    expect(options.windowsHide).toBe(true);
    expect(options.env.GIT_OPTIONAL_LOCKS).toBe("0");
    // Off Windows, simple-git's bare name with no PATH lookup.
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe("git");
    expect(resolveExecutableForSpawn).not.toHaveBeenCalled();
  });

  it("starts git on Windows by the absolute path its PATH lookup found", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("C:\\repo", ["C:\\repo\\a.log"], { platform: "win32" });
    await spawned();
    child.emit("close", 1, null);
    await promise;

    expect(vi.mocked(resolveExecutableForSpawn)).toHaveBeenCalledWith(
      "git",
      expect.any(Object),
      "win32"
    );
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(WINDOWS_GIT);
    expect(spawnArgs().slice(-3)).toEqual(["check-ignore", "--stdin", "-z"]);
  });

  it("drops GIT_LITERAL_PATHSPECS, which check-ignore refuses to run under", async () => {
    // The hardened env sets it, and check-ignore rejects pathspec magic
    // outright: every call dies `fatal: pathspec magic not supported by this
    // command: 'literal'` (exit 128) while it is present. Safe to drop only
    // for this command — it selects no files, it matches the literal pathname
    // it was handed against the repo's ignore patterns.
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"], { platform: "linux" });
    await spawned();
    child.emit("close", 1, null);
    await promise;
    const options = vi.mocked(spawn).mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(options.env.GIT_LITERAL_PATHSPECS).toBeUndefined();
  });

  it("does not pass --no-index, so tracked paths stay out of the result", async () => {
    // Default mode is what makes one spawn answer "ignored AND untracked":
    // git omits tracked files from check-ignore output entirely. --no-index
    // would report them and silently break the caller's skip predicate.
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"]);
    await spawned();
    child.emit("close", 1, null);
    await promise;
    expect(spawnArgs()).not.toContain("--no-index");
    expect(spawnArgs()).not.toContain("-v");
  });

  it("reassembles output split across chunks and drops the trailing empty token", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["one.log", "two.log"]);
    await spawned();
    child.stdout.emit("data", Buffer.from("one.l"));
    child.stdout.emit("data", Buffer.from("og\0two.log\0"));
    child.emit("close", 0, null);
    await expect(promise).resolves.toEqual(new Set(["one.log", "two.log"]));
  });

  it("preserves paths containing spaces, newlines and unicode", async () => {
    const odd = ["a b.log", "line\nbreak.log", "café/ünïcode.log"];
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", odd);
    await spawned();
    child.stdout.emit("data", Buffer.from(odd.join("\0") + "\0", "utf8"));
    child.emit("close", 0, null);
    // NUL framing is why these survive: no shell quoting, no line splitting.
    await expect(promise).resolves.toEqual(new Set(odd));
  });

  it("treats exit 1 as a valid empty result, not a failure", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["tracked.ts"]);
    await spawned();
    child.emit("close", 1, null);
    await expect(promise).resolves.toEqual(new Set());
  });

  it.each([
    [2, "generic failure"],
    [128, "fatal: outside repository"],
    [129, "usage error"],
  ])("rejects on exit %i and discards partial output", async (code, stderr) => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log", "/etc/hosts"]);
    await spawned();
    // A fatal can arrive after git already wrote matches for the paths it
    // processed. Trusting that prefix would skip a status refresh on a burst
    // that was never fully classified.
    child.stdout.emit("data", Buffer.from("a.log\0"));
    child.stderr.emit("data", Buffer.from(stderr));
    child.emit("close", code, null);
    await expect(promise).rejects.toThrow(`exit ${code}`);
  });

  it("rejects when git is killed by a signal", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"]);
    await spawned();
    // code is null on signal death; without this branch it would fall through
    // the `code === 0` / `code === 1` checks into a confusing "exit null".
    child.emit("close", null, "SIGKILL");
    await expect(promise).rejects.toThrow("killed by SIGKILL");
  });

  it("rejects on a spawn error", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"]);
    await spawned();
    child.emit("error", new Error("ENOENT"));
    await expect(promise).rejects.toThrow("ENOENT");
  });

  it("swallows stdin EPIPE and still settles from close", async () => {
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"]);
    await spawned();
    // git can exit before the body finishes writing; the stream then errors
    // after the process is already gone. `close` is the source of truth.
    child.stdin.emit("error", new Error("EPIPE"));
    child.emit("close", 1, null);
    await expect(promise).resolves.toEqual(new Set());
  });

  it("kills and rejects when the deadline expires", async () => {
    vi.useFakeTimers();
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"], { timeoutMs: 250 });
    await spawned();
    const assertion = expect(promise).rejects.toThrow("timed out after 250ms");
    await vi.advanceTimersByTimeAsync(250);
    await assertion;
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("clamps a caller deadline to the hard block ceiling", async () => {
    vi.useFakeTimers();
    nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"], {
      timeoutMs: GIT_BLOCK_TIMEOUT_MS * 10,
    });
    await spawned();
    const assertion = expect(promise).rejects.toThrow(`timed out after ${GIT_BLOCK_TIMEOUT_MS}ms`);
    await vi.advanceTimersByTimeAsync(GIT_BLOCK_TIMEOUT_MS);
    await assertion;
  });

  it("settles once: a close after the deadline cannot resolve the rejected promise", async () => {
    vi.useFakeTimers();
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"], { timeoutMs: 100 });
    await spawned();
    const assertion = expect(promise).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    child.stdout.emit("data", Buffer.from("a.log\0"));
    child.emit("close", 0, null);
    await assertion;
  });

  it("forwards the abort signal to spawn", async () => {
    const controller = new AbortController();
    const child = nextChild();
    const promise = checkIgnoredPaths("/repo", ["a.log"], { signal: controller.signal });
    await spawned();
    const options = vi.mocked(spawn).mock.calls[0][2] as { signal?: AbortSignal };
    expect(options.signal).toBe(controller.signal);
    child.emit("close", 1, null);
    await promise;
  });
});

describe("listUntrackedMatchingPatternFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("uses the pattern file as the only exclude source and expands directories", async () => {
    const child = nextChild();
    const promise = listUntrackedMatchingPatternFile("/repo", "/repo/.worktreeinclude");
    await spawned();
    child.stdout.emit("data", Buffer.from(".env\0certs/dev.pem\0"));
    child.emit("close", 0, null);

    await expect(promise).resolves.toEqual(new Set([".env", "certs/dev.pem"]));
    const args = spawnArgs();
    expect(args.slice(-5)).toEqual([
      "ls-files",
      "-z",
      "-o",
      "-i",
      "--exclude-from=/repo/.worktreeinclude",
    ]);
    // --exclude-standard would union the repo's own rules into the match.
    expect(args).not.toContain("--exclude-standard");
    expect(args).not.toContain("--directory");
  });

  it("kills git and rejects once output exceeds the byte cap", async () => {
    const child = nextChild();
    const promise = listUntrackedMatchingPatternFile("/repo", "/repo/.worktreeinclude", {
      maxStdoutBytes: 8,
    });
    await spawned();
    child.stdout.emit("data", Buffer.from("a.env\0b.env\0"));
    child.emit("close", 0, null);

    await expect(promise).rejects.toThrow("output exceeded 8 bytes");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("rejects on any non-zero exit", async () => {
    const child = nextChild();
    const promise = listUntrackedMatchingPatternFile("/repo", "/repo/.worktreeinclude");
    await spawned();
    child.stderr.emit("data", Buffer.from("fatal: cannot use /repo/.worktreeinclude"));
    child.emit("close", 128, null);

    await expect(promise).rejects.toThrow("exit 128");
  });
});

describe("listIgnoredDirectories", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("keeps only whole ignored directories from porcelain status", async () => {
    const child = nextChild();
    const promise = listIgnoredDirectories("/repo");
    await spawned();
    child.stdout.emit(
      "data",
      Buffer.from(
        [
          "?? pkg/",
          "!! .tmp/",
          "!! .env",
          "!! scratch/a.log",
          "!! pkg/node_modules/",
          " M src/index.ts",
          "!! odd name [x]/",
          "",
        ].join("\0")
      )
    );
    child.emit("close", 0, null);

    await expect(promise).resolves.toEqual([".tmp", "pkg/node_modules", "odd name [x]"]);
    const args = spawnArgs();
    // Only a rule matching the directory itself may exclude it: `traditional`
    // would collapse a parent whose current files merely all happen to match.
    expect(args).toContain("--ignored=matching");
    expect(args).toContain("--untracked-files=normal");
    expect(args).toContain("-z");
  });

  it("rejects rather than trust a partial listing", async () => {
    const child = nextChild();
    const promise = listIgnoredDirectories("/repo", { maxStdoutBytes: 8 });
    await spawned();
    child.stdout.emit("data", Buffer.from("!! .tmp/\0!! dist/\0"));
    child.emit("close", 0, null);

    await expect(promise).rejects.toThrow("output exceeded 8 bytes");
  });
});

describe("listDirectoriesHoldingTrackedPaths", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("asks nothing for an empty list", async () => {
    await expect(listDirectoriesHoldingTrackedPaths("/repo", [])).resolves.toEqual(new Set());
    expect(spawn).not.toHaveBeenCalled();
  });

  it("maps tracked paths back across case and Unicode normal forms", async () => {
    const nfd = "café";
    const child = nextChild();
    const promise = listDirectoriesHoldingTrackedPaths("/repo", [".tmp", "Build", nfd, "dist"]);
    await spawned();
    // The index spells both differently from the disk.
    child.stdout.emit("data", Buffer.from("build/after-pack.cjs\0café/keep.ts\0distant/x\0"));
    child.emit("close", 0, null);

    await expect(promise).resolves.toEqual(new Set(["Build", nfd]));
    const args = spawnArgs();
    expect(args).toContain(":(literal,icase)Build/");
    expect(args).toContain(`:(literal,icase)${nfd.normalize("NFC")}/`);
    expect(args).toContain(`:(literal,icase)${nfd}/`);
  });
});
