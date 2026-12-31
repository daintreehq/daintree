import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import path from "path";
import type { WorkspaceService } from "../WorkspaceService.js";
import type { WorkspaceHostEvent } from "../../../shared/types/workspace-host.js";

const mockSimpleGit = {
  outputHandler: vi.fn(),
  raw: vi.fn().mockResolvedValue(undefined),
  checkIsRepo: vi.fn().mockResolvedValue(true),
  branch: vi.fn().mockResolvedValue({ current: "main" }),
  branchLocal: vi.fn().mockResolvedValue({ all: [], current: "", branches: {}, detached: false }),
  // The tracking decision needs the real remote names to know where
  // `origin/main` splits; a repo with one remote is the ordinary case.
  getRemotes: vi.fn().mockResolvedValue([{ name: "origin", refs: { fetch: "url", push: "url" } }]),
};

vi.mock("simple-git", () => ({
  simpleGit: vi.fn(() => mockSimpleGit),
}));

vi.mock("../../utils/fs.js", () => ({
  waitForPathExists: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../utils/hardenedGit.js", () => ({
  createHardenedGit: vi.fn(() => mockSimpleGit),
  createStrictExitGit: vi.fn(() => mockSimpleGit),
  validateCwd: vi.fn(),
  validateBranchName: vi.fn(),
  getGitLocaleEnv: vi.fn().mockReturnValue({}),
}));

vi.mock("../../utils/git.js", () => ({
  invalidateGitStatusCache: vi.fn(),
  getWorktreeChangesWithStats: vi.fn().mockResolvedValue({
    head: "abc123",
    isDirty: false,
    stagedFileCount: 0,
    unstagedFileCount: 0,
    untrackedFileCount: 0,
    conflictedFileCount: 0,
    changedFileCount: 0,
    changes: [],
  }),
}));

const stampMocks = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("../../utils/worktreeCreationStamp.js", () => ({
  writeWorktreeCreationStamp: stampMocks.write,
}));
beforeEach(() => {
  stampMocks.write.mockReset().mockResolvedValue(undefined);
});

vi.mock("../../utils/gitUtils.js", () => ({
  getGitDir: vi.fn().mockReturnValue("/test/worktree/.git"),
  getGitCommonDir: vi.fn().mockReturnValue(null),
  clearGitDirCache: vi.fn(),
  clearGitCommonDirCache: vi.fn(),
}));

vi.mock("../../services/worktree/mood.js", () => ({
  categorizeWorktree: vi.fn().mockReturnValue("stable"),
}));

vi.mock("../../services/issueExtractor.js", () => ({
  extractIssueNumberSync: vi.fn().mockReturnValue(null),
  extractIssueNumber: vi.fn().mockResolvedValue(null),
  deriveIssueTitleFromBranch: vi.fn().mockReturnValue(undefined),
}));

vi.mock("../../services/worktree/index.js", () => ({
  AdaptivePollingStrategy: vi.fn(function () {
    return {
      getCurrentInterval: vi.fn().mockReturnValue(2000),
      updateInterval: vi.fn(),
      reportActivity: vi.fn(),
      updateConfig: vi.fn(),
      isCircuitBreakerTripped: vi.fn().mockReturnValue(false),
      reset: vi.fn(),
      setBaseInterval: vi.fn(),
      calculateNextInterval: vi.fn().mockReturnValue(2000),
      recordSuccess: vi.fn(),
      recordFailure: vi.fn(),
    };
  }),
  NoteFileReader: vi.fn(function () {
    return {
      read: vi.fn().mockResolvedValue({}),
    };
  }),
}));

vi.mock("../../services/PullRequestService.js", () => ({
  pullRequestService: {
    initialize: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    reset: vi.fn(),
    refresh: vi.fn(),
    getStatus: vi.fn().mockReturnValue({
      state: "idle",
      isPolling: false,
      candidateCount: 0,
      resolvedCount: 0,
      isEnabled: true,
    }),
  },
}));

vi.mock("../../services/events.js", () => ({
  events: new EventEmitter(),
}));

vi.mock("../../utils/gitFileWatcher.js", () => {
  return {
    GitFileWatcher: class {
      start() {
        return Promise.resolve(false);
      }
      setUpstreamRef() {}
      dispose() {}
    },
  };
});

vi.mock("fs/promises", () => ({
  stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  access: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockRejectedValue(new Error("ENOENT")),
  cp: vi.fn().mockResolvedValue(undefined),
  // Identity by default: no symlinks in unit tests. The containment check
  // (assertWorktreePathContained) realpaths the repo parent and the target's
  // nearest existing ancestor; identity keeps resolved paths unchanged.
  realpath: vi.fn().mockImplementation((p: string) => Promise.resolve(p)),
}));

const { mockRefreshWorktreeIndex } = vi.hoisted(() => ({
  mockRefreshWorktreeIndex: vi.fn(),
}));

vi.mock("../indexRefresh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../indexRefresh.js")>()),
  refreshWorktreeIndex: mockRefreshWorktreeIndex,
}));

vi.mock("../worktreeInclude.js", () => ({
  copyWorktreeIncludeFiles: vi.fn(),
}));

vi.mock("../worktreeClone.js", () => ({
  cloneIgnoredDirectories: vi.fn().mockResolvedValue([]),
}));

// Default to "exists" so pre-existing tests don't exercise the parent mkdir
// path unless they opt in by toggling the mock.
vi.mock("fs", () => ({
  existsSync: vi.fn().mockReturnValue(true),
}));

function flushAsyncTail(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Collision plumbing for the optimistic-add order: the first `worktree add -b
 * <branch>` rejects with git's stale-branch error (what a real repo produces),
 * `worktree list --porcelain` returns the given output (or rejects), and every
 * other git call resolves. Recovery behavior itself is asserted per test.
 */
function mockCollidingAdd(
  raw: ReturnType<typeof vi.fn>,
  branch: string,
  porcelain: string[] | Error
): void {
  raw.mockImplementation((args: string[]) => {
    if (args[0] === "worktree" && args[1] === "add" && args[2] === "-b" && args[3] === branch) {
      return Promise.reject(new Error(`fatal: a branch named '${branch}' already exists`));
    }
    if (args[0] === "worktree" && args[1] === "list") {
      return porcelain instanceof Error
        ? Promise.reject(porcelain)
        : Promise.resolve(porcelain.join("\n"));
    }
    return Promise.resolve(undefined);
  });
}

/** The last `worktree add` argv issued — recovery retries follow the failed optimistic add. */
function lastWorktreeAddCall(raw: ReturnType<typeof vi.fn>): string[] | undefined {
  const calls = raw.mock.calls.filter((call) => call[0][0] === "worktree" && call[0][1] === "add");
  return calls.at(-1)?.[0];
}

describe("WorkspaceService.createWorktree", () => {
  let service: WorkspaceService;
  let waitForPathExists: any;
  let mockSendEvent: any;

  beforeEach(async () => {
    vi.clearAllMocks();

    // restoreAllMocks (in afterEach) wipes mockResolvedValue so we re-anchor
    // the defaults each test. Without this, branchLocal returns undefined on
    // the second test onwards, which the createWorktree pre-flight handles
    // via try/catch — but the fallback masks real test failures.
    mockSimpleGit.raw.mockResolvedValue(undefined);
    mockSimpleGit.outputHandler.mockReset();
    mockSimpleGit.checkIsRepo.mockResolvedValue(true);
    mockSimpleGit.branch.mockResolvedValue({ current: "main" });
    mockSimpleGit.branchLocal.mockResolvedValue({
      all: [],
      current: "",
      branches: {},
      detached: false,
    });

    const fsModule = await import("../../utils/fs.js");
    waitForPathExists = vi.mocked(fsModule.waitForPathExists);

    // Re-anchor realpath to identity each test so a per-test symlink override
    // (the containment-escape cases below) can't leak into later tests.
    const fsPromisesModule = await import("fs/promises");
    vi.mocked(fsPromisesModule.realpath).mockImplementation((p: any) => Promise.resolve(p));

    const worktreeIncludeModule = await import("../worktreeInclude.js");
    vi.mocked(worktreeIncludeModule.copyWorktreeIncludeFiles).mockResolvedValue({
      copied: 0,
      skippedExisting: 0,
      skippedUnsafe: 0,
      skippedOversized: 0,
      skippedOverLimit: 0,
    });

    mockSendEvent = vi.fn();
    mockRefreshWorktreeIndex.mockReset().mockResolvedValue(undefined);

    const WorkspaceServiceModule = await import("../WorkspaceService.js");
    service = new WorkspaceServiceModule.WorkspaceService(mockSendEvent);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes --no-track on issue-mode git add and emits success with the direct-built worktree id", async () => {
    const requestId = "test-request-123";
    const expectedWorktreePath = path.resolve("/test/worktree");
    const options = {
      baseBranch: "main",
      newBranch: "feature/test",
      path: "/test/worktree",
    };

    const listSpy = vi.spyOn(service["listService"], "list");

    await service.createWorktree(requestId, "/test/root", options);

    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "-b",
      "feature/test",
      "--no-track",
      "--end-of-options",
      "/test/worktree",
      "main",
    ]);

    expect(waitForPathExists).toHaveBeenCalledWith(expectedWorktreePath, {
      timeoutMs: 500,
      initialRetryDelayMs: 50,
      maxRetryDelayMs: 800,
    });

    const gitCallOrder = mockSimpleGit.raw.mock.invocationCallOrder[0];
    const waitCallOrder = waitForPathExists.mock.invocationCallOrder[0];
    expect(gitCallOrder).toBeLessThan(waitCallOrder);

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "test-request-123",
        success: true,
        worktreeId: expectedWorktreePath,
      })
    );

    // Opt 3: the O(N²) `git worktree list --porcelain` call on the success
    // path is gone — the Worktree object is built directly from inputs.
    await flushAsyncTail();
    expect(listSpy).not.toHaveBeenCalled();
  });

  describe("reporting progress", () => {
    function progressEvents(): WorkspaceHostEvent[] {
      const events: WorkspaceHostEvent[] = mockSendEvent.mock.calls.flat();
      return events.filter((event) => event.type === "worktree-create-progress");
    }

    it("names the checkout, then relays git's percentage under the requested path", async () => {
      let attach!: (command: string, stdout: EventEmitter, stderr: EventEmitter) => void;
      mockSimpleGit.outputHandler.mockImplementation((handler: typeof attach) => {
        attach = handler;
      });
      mockSimpleGit.raw.mockImplementation(async (args: string[]) => {
        if (args[0] !== "worktree") return undefined;
        const stderr = new EventEmitter();
        attach("git", new EventEmitter(), stderr);
        stderr.emit("data", Buffer.from("Updating files:  42% (42/100)\r"));
        return undefined;
      });

      // Spelled as a caller might, since the view matches on what it sent.
      const requested = "/test/nested/../worktree";
      await service.createWorktree("req-progress", "/test/root", {
        baseBranch: "main",
        newBranch: "feature/progress",
        path: requested,
      });

      expect(progressEvents()).toEqual([
        {
          type: "worktree-create-progress",
          path: requested,
          progress: { stage: "checkout" },
        },
        {
          type: "worktree-create-progress",
          path: requested,
          progress: { stage: "checkout", percent: 42 },
        },
      ]);
    });

    it("relays the checkout that follows a branch-name collision", async () => {
      let attach!: (command: string, stdout: EventEmitter, stderr: EventEmitter) => void;
      mockSimpleGit.outputHandler.mockImplementation((handler: typeof attach) => {
        attach = handler;
      });
      mockSimpleGit.raw.mockImplementation(async (args: string[]) => {
        if (args[0] !== "worktree") return undefined;
        const stderr = new EventEmitter();
        attach("git", new EventEmitter(), stderr);
        if (args[1] !== "add") return "";
        if (args.includes("-b")) throw new Error("fatal: a branch named 'taken' already exists");
        stderr.emit("data", Buffer.from("Updating files:  57% (57/100)\r"));
        return undefined;
      });

      await service.createWorktree("req-collision", "/test/root", {
        baseBranch: "main",
        newBranch: "taken",
        path: "/test/worktree",
      });

      expect(progressEvents().at(-1)).toMatchObject({
        path: "/test/worktree",
        progress: { stage: "checkout", percent: 57 },
      });
    });

    it("says a creation is queued while another one in the repository runs", async () => {
      let finishFirst!: () => void;
      mockSimpleGit.raw.mockImplementationOnce(
        () => new Promise<void>((resolve) => (finishFirst = resolve))
      );
      const create = (name: string) =>
        service.createWorktree(`req-${name}`, "/test/root", {
          baseBranch: "main",
          newBranch: name,
          path: `/test/${name}`,
        });

      const first = create("first");
      const second = create("second");
      await vi.waitFor(() => expect(finishFirst).toBeDefined());
      expect(progressEvents()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "/test/second",
            progress: { stage: "queued" },
          }),
          expect.objectContaining({
            path: "/test/first",
            progress: { stage: "checkout" },
          }),
        ])
      );
      expect(progressEvents()).toHaveLength(2);

      finishFirst();
      await Promise.all([first, second]);
      expect(progressEvents().at(-1)).toMatchObject({
        path: "/test/second",
        progress: { stage: "checkout" },
      });
    });
  });

  it("stamps the new worktree's own git directory as Daintree's, and a failed stamp fails nothing (#17321)", async () => {
    stampMocks.write.mockRejectedValueOnce(new Error("EACCES"));
    const { getGitDir } = await import("../../utils/gitUtils.js");
    vi.mocked(getGitDir).mockImplementation(((target: string) =>
      Promise.resolve(
        path.resolve(target) === path.resolve("/test/worktree")
          ? "/test/root/.git/worktrees/worktree"
          : "/test/root/.git"
      )) as typeof getGitDir);

    await service.createWorktree("req-stamp", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/stamped",
      path: "/test/worktree",
    });

    expect(stampMocks.write).toHaveBeenCalledWith("/test/root/.git/worktrees/worktree", {
      createdAt: expect.any(Number),
      branch: "feature/stamped",
    });
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-stamp",
        success: true,
      })
    );
  });

  it("uses the real path as the created worktree id", async () => {
    const fsPromisesModule = await import("fs/promises");
    const requestId = "test-request-realpath";
    const rootPath = path.resolve("/test/repo");
    const requestedPath = path.resolve("/test/worktree");
    const expectedRealPath = path.resolve("/test/canonical-worktree");

    vi.mocked(fsPromisesModule.realpath).mockImplementation((p: any) =>
      Promise.resolve(String(p) === requestedPath ? expectedRealPath : String(p))
    );

    await service.createWorktree(requestId, rootPath, {
      baseBranch: "main",
      newBranch: "feature/realpath",
      path: requestedPath,
    });

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId,
        success: true,
        worktreeId: expectedRealPath,
      })
    );
    expect(service["monitors"].has(expectedRealPath)).toBe(true);
    expect(service["monitors"].has(requestedPath)).toBe(false);
  });

  it("coalesces concurrent duplicate create requests while the first git add is in flight", async () => {
    const expectedWorktreePath = path.resolve("/test/worktree-duplicate");
    const options = {
      baseBranch: "main",
      newBranch: "feature/duplicate",
      path: "/test/worktree-duplicate",
    };

    let resolveAdd!: () => void;
    let markAddStarted!: () => void;
    const addStarted = new Promise<void>((resolve) => {
      markAddStarted = resolve;
    });
    const addFinished = new Promise<void>((resolve) => {
      resolveAdd = resolve;
    });

    mockSimpleGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        markAddStarted();
        return addFinished;
      }
      return Promise.resolve(undefined);
    });

    const firstCreate = service.createWorktree("req-duplicate-a", "/test/root", options);
    await addStarted;

    const secondCreate = service.createWorktree("req-duplicate-b", "/test/root", options);
    await flushAsyncTail();

    const addCallsBeforeRelease = mockSimpleGit.raw.mock.calls.filter(
      (call) => call[0][0] === "worktree" && call[0][1] === "add"
    );
    expect(addCallsBeforeRelease).toHaveLength(1);

    resolveAdd();
    await Promise.all([firstCreate, secondCreate]);

    const addCalls = mockSimpleGit.raw.mock.calls.filter(
      (call) => call[0][0] === "worktree" && call[0][1] === "add"
    );
    expect(addCalls).toHaveLength(1);

    const createResultCalls = mockSendEvent.mock.calls.filter(
      ([event]: [{ type: string }]) => event.type === "create-worktree-result"
    );
    const createResultEvents = createResultCalls.map(
      ([event]: [{ type: string; requestId?: string; success?: boolean; worktreeId?: string }]) =>
        event
    );

    expect(createResultEvents).toHaveLength(2);
    expect(createResultEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: "req-duplicate-a",
          success: true,
          worktreeId: expectedWorktreePath,
        }),
        expect.objectContaining({
          requestId: "req-duplicate-b",
          success: true,
          worktreeId: expectedWorktreePath,
        }),
      ])
    );
    expect(service["monitors"].has(expectedWorktreePath)).toBe(true);
  });

  it("preserves issue-mode-only --no-track: useExistingBranch argv is unchanged", async () => {
    const requestId = "test-request-456";
    const options = {
      baseBranch: "main",
      newBranch: "existing-branch",
      path: "/test/worktree2",
      useExistingBranch: true,
    };

    await service.createWorktree(requestId, "/test/root", options);

    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "--end-of-options",
      "/test/worktree2",
      "existing-branch",
    ]);
    expect(waitForPathExists).toHaveBeenCalledWith(
      path.resolve("/test/worktree2"),
      expect.objectContaining({ timeoutMs: 500 })
    );
  });

  it("tracks a remote base only when the new branch is its counterpart", async () => {
    // `-b feature/remote --track origin/main` would write
    // `branch.feature/remote.merge = refs/heads/main`, pointing a brand new
    // topic branch at the BASE. Everything downstream then reads that as the
    // branch's own remote counterpart.
    const requestId = "test-request-789";
    const options = {
      baseBranch: "origin/main",
      newBranch: "feature/remote",
      path: "/test/worktree3",
      fromRemote: true,
    };

    await service.createWorktree(requestId, "/test/root", options);

    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "-b",
      "feature/remote",
      "--no-track",
      "--end-of-options",
      "/test/worktree3",
      "origin/main",
    ]);
    expect(waitForPathExists).toHaveBeenCalledWith(
      path.resolve("/test/worktree3"),
      expect.objectContaining({ timeoutMs: 500 })
    );
  });

  it.each([
    ["a local branch of that name exists", "refs/heads/remotes/origin/foo\n", true],
    ["only a nested one does", "refs/heads/remotes/origin/foo/bar\n", false],
  ])("spells a remotes/ base in full when %s", async (_case, listing, qualified) => {
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "for-each-ref" ? listing : undefined
    );

    await service.createWorktree("req-remotes-base", "/test/root", {
      baseBranch: "remotes/origin/foo",
      newBranch: "feature/test",
      path: "/test/worktree",
    });

    const add = mockSimpleGit.raw.mock.calls
      .map((call: unknown[]) => call[0] as string[])
      .find((args: string[]) => args[0] === "worktree" && args[1] === "add");
    expect(add?.at(-1)).toBe(qualified ? "refs/heads/remotes/origin/foo" : "remotes/origin/foo");
  });

  it("handles delayed directory creation", async () => {
    const requestId = "test-request-delayed";
    const options = {
      baseBranch: "main",
      newBranch: "feature/delayed",
      path: "/test/worktree-delayed",
    };

    let resolveWait: (() => void) | undefined;
    const waitPromise = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    waitForPathExists.mockReturnValue(waitPromise);

    const createPromise = service.createWorktree(requestId, "/test/root", options);

    // The pre-flight branchLocal check (added for #6463) adds one microtask
    // hop before git.raw is reached on the happy path; flush via setImmediate
    // so this assertion isn't tied to the precise tick count.
    await flushAsyncTail();
    expect(mockSimpleGit.raw).toHaveBeenCalled();
    expect(waitForPathExists).toHaveBeenCalledTimes(1);

    const createResultCalls = mockSendEvent.mock.calls.filter(
      ([event]: [{ type: string }]) => event?.type === "create-worktree-result"
    );
    // Result event must NOT fire while waitForPathExists is unresolved — that
    // guard preserves the contract that the directory exists before callers
    // use it.
    expect(createResultCalls).toHaveLength(0);

    resolveWait!();
    await createPromise;

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        success: true,
      })
    );
  });

  it("skips monitor registration and tail work when waitForPathExists fails", async () => {
    const requestId = "test-request-fail";
    const options = {
      baseBranch: "main",
      newBranch: "feature/fail",
      path: "/test/worktree-fail",
    };

    waitForPathExists.mockRejectedValueOnce(new Error("Path does not exist"));

    const invalidateSpy = vi.spyOn(service["listService"], "invalidateCache");
    const listSpy = vi.spyOn(service["listService"], "list");
    const copySpy = vi.spyOn(service["lifecycleService"], "copyDaintreeDir");

    await service.createWorktree(requestId, "/test/root", options);
    await flushAsyncTail();

    expect(mockSendEvent).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(service["monitors"].has(path.resolve("/test/worktree-fail"))).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(copySpy).not.toHaveBeenCalled();
  });

  it("emits create-worktree-result before the fire-and-forget tail resolves", async () => {
    const requestId = "test-request-tail-order";
    const options = {
      baseBranch: "main",
      newBranch: "feature/tail-order",
      path: "/test/worktree-tail-order",
    };

    let resolveCopy: (() => void) | undefined;
    const copyPromise = new Promise<void>((resolve) => {
      resolveCopy = resolve;
    });
    const copySpy = vi
      .spyOn(service["lifecycleService"], "copyDaintreeDir")
      .mockImplementation(() => copyPromise);

    await service.createWorktree(requestId, "/test/root", options);

    // Event fires after synchronous monitor registration but before the tail
    // (copyDaintreeDir) resolves.
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "test-request-tail-order",
        success: true,
      })
    );

    // copyDaintreeDir is running in the tail — not resolved yet.
    await flushAsyncTail();
    expect(copySpy).toHaveBeenCalled();

    resolveCopy!();
    await flushAsyncTail();
  });

  it("copies .worktreeinclude files in the copy-config stage, after .daintree/", async () => {
    const { copyWorktreeIncludeFiles } = await import("../worktreeInclude.js");
    const copySpy = vi.spyOn(service["lifecycleService"], "copyDaintreeDir");
    const statuses: Array<string | undefined> = [];
    vi.mocked(copyWorktreeIncludeFiles).mockImplementationOnce(async () => {
      const monitor = service["monitors"].get(path.resolve("/test/worktree-include"));
      statuses.push(monitor?.setupStatus?.stage);
      return {
        copied: 1,
        skippedExisting: 0,
        skippedUnsafe: 0,
        skippedOversized: 0,
        skippedOverLimit: 0,
      };
    });

    await service.createWorktree("req-include", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/include",
      path: "/test/worktree-include",
    });
    await flushAsyncTail();

    expect(copyWorktreeIncludeFiles).toHaveBeenCalledWith(
      "/test/root",
      path.resolve("/test/worktree-include")
    );
    expect(copySpy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(copyWorktreeIncludeFiles).mock.invocationCallOrder[0]
    );
    expect(statuses).toEqual(["copy-config"]);
  });

  it("clones cloneIgnored directories in copy-config, before submodules and setup, and keeps the result", async () => {
    const { copyWorktreeIncludeFiles } = await import("../worktreeInclude.js");
    const { cloneIgnoredDirectories } = await import("../worktreeClone.js");
    const worktreePath = path.resolve("/test/worktree-clone");
    const monitorFor = () => service["monitors"].get(worktreePath);
    vi.spyOn(service["lifecycleService"], "loadConfig").mockResolvedValue({
      cloneIgnored: ["node_modules", ".venv"],
      setup: ["npm install"],
    });
    const stageAtClone: Array<string | undefined> = [];
    vi.mocked(cloneIgnoredDirectories).mockImplementationOnce(async () => {
      stageAtClone.push(monitorFor()?.setupStatus?.stage);
      return [
        { path: "node_modules", outcome: "cloned" },
        {
          path: ".venv",
          outcome: "skipped",
          reason: "This volume doesn't support copy-on-write clones",
        },
      ];
    });
    let clonesAtSubmodules: unknown;
    const submodulesSpy = vi
      .spyOn(
        service as unknown as {
          initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
        },
        "initWorktreeSubmodules"
      )
      .mockImplementation(async () => {
        clonesAtSubmodules = monitorFor()?.setupStatus?.clones;
        return { ok: true };
      });
    const setupSpy = vi
      .spyOn(service["lifecycleService"], "runLifecycleSetup")
      .mockResolvedValue({ shouldProvision: false, needsApproval: false });

    await service.createWorktree("req-clone", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/clone",
      path: "/test/worktree-clone",
    });
    await flushAsyncTail();

    expect(cloneIgnoredDirectories).toHaveBeenCalledWith(
      "/test/root",
      worktreePath,
      ["node_modules", ".venv"],
      { signal: expect.any(AbortSignal) }
    );
    expect(stageAtClone).toEqual(["copy-config"]);
    const cloneOrder = vi.mocked(cloneIgnoredDirectories).mock.invocationCallOrder[0];
    expect(vi.mocked(copyWorktreeIncludeFiles).mock.invocationCallOrder[0]).toBeLessThan(
      cloneOrder
    );
    expect(cloneOrder).toBeLessThan(submodulesSpy.mock.invocationCallOrder[0]);
    expect(cloneOrder).toBeLessThan(setupSpy.mock.invocationCallOrder[0]);
    const expectedClones = [
      { path: "node_modules", outcome: "cloned" },
      {
        path: ".venv",
        outcome: "skipped",
        reason: "This volume doesn't support copy-on-write clones",
      },
    ];
    expect(clonesAtSubmodules).toEqual(expectedClones);
    // A skipped clone is not a setup failure, and it outlives the stage.
    expect(monitorFor()?.setupStatus).toMatchObject({ state: "ready", clones: expectedClones });
  });

  it("does not run the clone step when the config names no directories", async () => {
    const { cloneIgnoredDirectories } = await import("../worktreeClone.js");
    vi.spyOn(service["lifecycleService"], "loadConfig").mockResolvedValue({
      setup: ["npm install"],
    });

    await service.createWorktree("req-no-clone", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/no-clone",
      path: "/test/worktree-no-clone",
    });
    await flushAsyncTail();

    expect(cloneIgnoredDirectories).not.toHaveBeenCalled();
    const status = service["monitors"].get(path.resolve("/test/worktree-no-clone"))?.setupStatus;
    expect(status).toBeDefined();
    expect(status && "clones" in status).toBe(false);
  });

  it("aborts an in-flight clone when the worktree's monitor is removed", async () => {
    const { cloneIgnoredDirectories } = await import("../worktreeClone.js");
    const worktreePath = path.resolve("/test/worktree-clone-removed");
    vi.spyOn(service["lifecycleService"], "loadConfig").mockResolvedValue({
      cloneIgnored: ["node_modules"],
    });
    let cloneSignal: AbortSignal | undefined;
    let releaseClone!: () => void;
    vi.mocked(cloneIgnoredDirectories).mockImplementationOnce(async (_src, _dest, _e, opts) => {
      cloneSignal = opts?.signal;
      await new Promise<void>((resolve) => {
        releaseClone = resolve;
      });
      return [{ path: "node_modules", outcome: "skipped", reason: "Setup was cancelled" }];
    });

    await service.createWorktree("req-clone-removed", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/clone-removed",
      path: "/test/worktree-clone-removed",
    });
    await flushAsyncTail();
    expect(cloneSignal?.aborted).toBe(false);

    service["removeMonitor"](worktreePath);

    expect(cloneSignal?.aborted).toBe(true);
    releaseClone();
    await flushAsyncTail();
  });

  it("never starts a clone once teardown has begun, even mid config read or before the step", async () => {
    const { copyWorktreeIncludeFiles } = await import("../worktreeInclude.js");
    const { cloneIgnoredDirectories } = await import("../worktreeClone.js");
    vi.spyOn(service["lifecycleService"], "runLifecycleTeardown").mockResolvedValue(undefined);

    // Teardown arrives while the config naming the clones is still being read.
    let releaseConfig!: () => void;
    vi.spyOn(service["lifecycleService"], "loadConfig").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseConfig = resolve;
      });
      return { cloneIgnored: ["node_modules"] };
    });
    await service.createWorktree("req-clone-mid-config", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/clone-mid-config",
      path: "/test/worktree-clone-mid-config",
    });
    await flushAsyncTail();
    const midConfig = service["monitors"].get(path.resolve("/test/worktree-clone-mid-config"))!;
    expect(releaseConfig).toBeDefined();
    const teardown = service["runLifecycleTeardown"](midConfig.path, midConfig);
    releaseConfig();
    await teardown;
    await flushAsyncTail();

    // Teardown arrives before the tail even reaches its clone step.
    let releaseInclude!: () => void;
    vi.mocked(copyWorktreeIncludeFiles).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseInclude = resolve;
      });
      return {
        copied: 0,
        skippedExisting: 0,
        skippedUnsafe: 0,
        skippedOversized: 0,
        skippedOverLimit: 0,
      };
    });
    vi.spyOn(service["lifecycleService"], "loadConfig").mockResolvedValue({
      cloneIgnored: ["node_modules"],
    });
    await service.createWorktree("req-clone-before-step", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/clone-before-step",
      path: "/test/worktree-clone-before-step",
    });
    await flushAsyncTail();
    const beforeStep = service["monitors"].get(path.resolve("/test/worktree-clone-before-step"))!;
    await service["runLifecycleTeardown"](beforeStep.path, beforeStep);
    releaseInclude();
    await flushAsyncTail();
    await flushAsyncTail();

    expect(cloneIgnoredDirectories).not.toHaveBeenCalled();
  });

  it("holds teardown until a cancelled clone has wound down", async () => {
    const { cloneIgnoredDirectories } = await import("../worktreeClone.js");
    vi.spyOn(service["lifecycleService"], "runLifecycleTeardown").mockResolvedValue(undefined);
    vi.spyOn(service["lifecycleService"], "loadConfig").mockResolvedValue({
      cloneIgnored: ["node_modules"],
    });
    let windDown!: () => void;
    vi.mocked(cloneIgnoredDirectories).mockImplementationOnce(async (_src, _dest, _e, opts) => {
      await new Promise<void>((resolve) =>
        opts?.signal?.addEventListener("abort", () => resolve(), { once: true })
      );
      // The child is killed but has not exited, and staging is not yet gone.
      await new Promise<void>((resolve) => {
        windDown = resolve;
      });
      return [{ path: "node_modules", outcome: "skipped", reason: "Setup was cancelled" }];
    });

    await service.createWorktree("req-clone-teardown", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/clone-teardown",
      path: "/test/worktree-clone-teardown",
    });
    await flushAsyncTail();
    const monitor = service["monitors"].get(path.resolve("/test/worktree-clone-teardown"))!;
    let tornDown = false;
    const teardown = service["runLifecycleTeardown"](monitor.path, monitor).then(() => {
      tornDown = true;
    });
    // A second canceller, as a retried delete would be, waits on the same run.
    let secondDone = false;
    const second = service["setupCoordinator"].cancelCloneRun(monitor).then(() => {
      secondDone = true;
    });
    await flushAsyncTail();
    await flushAsyncTail();
    expect(tornDown).toBe(false);
    expect(secondDone).toBe(false);

    windDown();
    await Promise.all([teardown, second]);
    expect(tornDown).toBe(true);
    expect(secondDone).toBe(true);
  });

  it("logs async tail failure without firing a second create-worktree-result event", async () => {
    const requestId = "test-request-tail-fail";
    const options = {
      baseBranch: "main",
      newBranch: "feature/tail-fail",
      path: "/test/worktree-tail-fail",
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(service["lifecycleService"], "copyDaintreeDir").mockRejectedValueOnce(
      new Error("copyDaintreeDir exploded")
    );

    await service.createWorktree(requestId, "/test/root", options);
    await flushAsyncTail();

    // Exactly one create-worktree-result event, and it's the success event —
    // tail failure is logged but never reaches the renderer as a second
    // create-worktree-result. (worktree-update events from monitor
    // registration are a different event type and don't count.)
    const createResultCalls = mockSendEvent.mock.calls.filter(
      ([event]: [{ type: string }]) => event?.type === "create-worktree-result"
    );
    expect(createResultCalls).toHaveLength(1);
    expect(createResultCalls[0][0]).toEqual(
      expect.objectContaining({
        type: "create-worktree-result",
        success: true,
      })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("createWorktree async tail failed"),
      expect.any(Error)
    );

    warnSpy.mockRestore();
  });

  it("never emits the create result with no setup status recorded", async () => {
    // The create result means "git is done", not "the worktree is usable" —
    // config copy, submodule init and the setup script all run afterwards. An
    // ABSENT status means "this host process did not create this worktree", so
    // if the result could go out before one was written, the caller could not
    // tell its own brand-new worktree from a pre-existing one.
    //
    // The observed value is `running` rather than `pending`: the tail's IIFE
    // runs synchronously up to its first `await`, which is past the
    // config-copy stamp. `pending` is written first and does reach the wire on
    // its own snapshot, but it is superseded within the same tick.
    let stateAtEmission: string | undefined;
    mockSendEvent.mockImplementation((event: { type: string; worktreeId?: string }) => {
      if (event.type === "create-worktree-result" && event.worktreeId) {
        stateAtEmission = service["monitors"].get(event.worktreeId)?.setupStatus?.state;
      }
    });

    await service.createWorktree("req-setup-pending", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/setup-pending",
      path: "/test/worktree-setup-pending",
    });

    // Exactly `running`, not "one of two": the tail's IIFE runs synchronously
    // up to its first await, which is past the config-copy stamp. Asserting the
    // set would let a reordering that changes the observable contract pass.
    expect(stateAtEmission).toBe("running");
  });

  it("reaches ready once the whole tail has run, including with no setup commands", async () => {
    // The gap `setupStatus` exists to close: `lifecycleStatus` is never written
    // at all when a project declares no setup commands, so it cannot be read as
    // "setup finished" — only this field settles on every path.
    //
    // The submodule pass is stubbed clean rather than left to the shared git
    // mock, whose default `raw` resolves `undefined` — which the roster read
    // correctly treats as a failure, not as "no submodules".
    vi.spyOn(
      service as unknown as {
        initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
      },
      "initWorktreeSubmodules"
    ).mockResolvedValue({ ok: true });

    await service.createWorktree("req-setup-ready", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/setup-ready",
      path: "/test/worktree-setup-ready",
    });
    await flushAsyncTail();

    const status = service["monitors"].get(path.resolve("/test/worktree-setup-ready"))?.setupStatus;
    expect(status?.state).toBe("ready");
    expect(status?.completedAt).toBeGreaterThan(0);
  });

  it("settles failed from the REAL submodule pass, not a stubbed verdict", async () => {
    // The tests below stub `initWorktreeSubmodules` to return the verdict they
    // then assert on, which proves the tail reads a verdict but not that the
    // real method produces the right one. This runs the real method — its
    // roster read resolves a non-string, the "unreadable roster" case — through
    // the real tail, so a regression where it logs the error but still returns
    // `{ ok: true }` fails here instead of shipping a `ready` unbuildable tree.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "ls-files" ? undefined : undefined
    );

    await service.createWorktree("req-submodule-real", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/submodule-real",
      path: "/test/worktree-submodule-real",
      submoduleInit: "all",
    });
    await flushAsyncTail();

    const status = service["monitors"].get(
      path.resolve("/test/worktree-submodule-real")
    )?.setupStatus;
    expect(status?.state).toBe("failed");
    expect(status?.stage).toBe("submodules");
    expect(status?.error).toContain("no readable output");
    warnSpy.mockRestore();
  });

  it("does not report ready when submodule initialization fails", async () => {
    // Submodule init does not throw — it logs, emits a lifecycle-setup-error
    // event, and returns. Inferring the verdict from `lifecycleStatus`
    // afterwards therefore saw no failed "setup" phase and marked the worktree
    // ready, which is precisely the "born unbuildable" tree the option exists
    // to prevent being reported as usable.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const submodulesSpy = vi
      .spyOn(
        service as unknown as {
          initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
        },
        "initWorktreeSubmodules"
      )
      .mockResolvedValue({ ok: false, error: "Submodule initialization failed: no such remote" });

    await service.createWorktree("req-submodule-failed", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/submodule-failed",
      path: "/test/worktree-submodule-failed",
    });
    await flushAsyncTail();

    const status = service["monitors"].get(
      path.resolve("/test/worktree-submodule-failed")
    )?.setupStatus;
    expect(status?.state).toBe("failed");
    expect(status?.stage).toBe("submodules");
    expect(status?.error).toContain("no such remote");
    submodulesSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("still runs the setup script after a submodule failure, but does not call it ready", async () => {
    // Two rules meet here and neither yields. One unreachable private submodule
    // must not leave the worktree completely unprovisioned — there is no retry
    // path for setup — so the tail carries on. But the tree is demonstrably
    // unbuildable, so it must not end up reported as `ready` either.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(
      service as unknown as {
        initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
      },
      "initWorktreeSubmodules"
    ).mockResolvedValue({ ok: false, error: "Submodule initialization failed" });
    const setupSpy = vi
      .spyOn(service["setupCoordinator"], "runLifecycleSetup")
      .mockResolvedValue({ ok: true });

    await service.createWorktree("req-submodule-continue", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/submodule-continue",
      path: "/test/worktree-submodule-continue",
    });
    await flushAsyncTail();

    expect(setupSpy).toHaveBeenCalledTimes(1);
    const status = service["monitors"].get(
      path.resolve("/test/worktree-submodule-continue")
    )?.setupStatus;
    expect(status?.state).toBe("failed");
    // The submodule failure is the root cause and wins over a later one.
    expect(status?.stage).toBe("submodules");
    warnSpy.mockRestore();
  });

  it("does not report ready when the setup script exits non-zero", async () => {
    // A failed setup script RESOLVES — it reports itself on `lifecycleStatus`
    // rather than throwing — so arriving at the end of the tail is not evidence
    // of success.
    vi.spyOn(
      service as unknown as {
        initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
      },
      "initWorktreeSubmodules"
    ).mockResolvedValue({ ok: true });

    const monitorFor = (p: string) => service["monitors"].get(path.resolve(p));
    vi.spyOn(service["lifecycleService"], "runLifecycleSetup").mockImplementation(
      async (worktreeId: string) => {
        service["monitors"].get(worktreeId)?.setLifecycleStatus({
          phase: "setup",
          state: "failed",
          startedAt: Date.now(),
          completedAt: Date.now(),
          error: "npm ci exited 1",
        });
        return { shouldProvision: false, needsApproval: false };
      }
    );

    await service.createWorktree("req-setup-script-failed", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/setup-script-failed",
      path: "/test/worktree-setup-script-failed",
    });
    await flushAsyncTail();

    const status = monitorFor("/test/worktree-setup-script-failed")?.setupStatus;
    expect(status?.state).toBe("failed");
    expect(status?.stage).toBe("setup-script");
    expect(status?.error).toContain("npm ci exited 1");
  });

  it("settles on needs-approval, not ready, when the setup commands are unapproved", async () => {
    vi.spyOn(
      service as unknown as {
        initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
      },
      "initWorktreeSubmodules"
    ).mockResolvedValue({ ok: true });
    vi.spyOn(service["lifecycleService"], "runLifecycleSetup").mockResolvedValue({
      shouldProvision: false,
      needsApproval: true,
    });
    (service as unknown as { projectRootPath: string }).projectRootPath = "/test/root";
    const provisionSpy = vi.spyOn(service, "runResourceAction");

    await service.createWorktree("req-setup-needs-approval", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/setup-needs-approval",
      path: "/test/worktree-setup-needs-approval",
      provisionResource: true,
    });
    await flushAsyncTail();

    const status = service["monitors"].get(
      path.resolve("/test/worktree-setup-needs-approval")
    )?.setupStatus;
    expect(status?.state).toBe("needs-approval");
    expect(status?.stage).toBe("setup-script");
    expect(provisionSpy).not.toHaveBeenCalled();
  });

  it("does not report ready when auto-provisioning fails", async () => {
    // Provisioning resolves `{ success: false }` rather than throwing, and it
    // overwrites `lifecycleStatus` with its own `resource-provision` phase — so
    // a verdict read back from that field saw no failed "setup" phase and
    // called a worktree with no resource ready.
    vi.spyOn(
      service as unknown as {
        initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
      },
      "initWorktreeSubmodules"
    ).mockResolvedValue({ ok: true });

    vi.spyOn(service["lifecycleService"], "runLifecycleSetup").mockResolvedValue({
      shouldProvision: true,
      needsApproval: false,
    });
    // Auto-provision is guarded on the host having a loaded project.
    (service as unknown as { projectRootPath: string }).projectRootPath = "/test/root";
    const provisionSpy = vi
      .spyOn(service, "runResourceAction")
      .mockResolvedValue({ success: false, error: "devbox quota exceeded" });

    await service.createWorktree("req-provision-failed", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/provision-failed",
      path: "/test/worktree-provision-failed",
      provisionResource: true,
    });
    await flushAsyncTail();

    expect(provisionSpy).toHaveBeenCalled();
    const status = service["monitors"].get(
      path.resolve("/test/worktree-provision-failed")
    )?.setupStatus;
    expect(status?.state).toBe("failed");
    expect(status?.error).toContain("devbox quota exceeded");
  });

  it("reports the branch it landed on with the create result", async () => {
    // The renderer has no race-free way to read this back: worktree rows travel
    // over the project port while this result answers on the parent-process
    // transport, with no ordering between them.
    let addAttempts = 0;
    mockSimpleGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        addAttempts += 1;
        if (addAttempts === 1) {
          return Promise.reject(new Error("fatal: a branch named 'feature/foo' already exists"));
        }
      }
      return Promise.resolve(undefined);
    });
    mockSimpleGit.branchLocal.mockResolvedValue({ all: ["main", "feature/foo"] });

    await service.createWorktree("req-report-branch", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-report-branch",
    });

    type CreateResultEvent = {
      type: string;
      requestId?: string;
      success?: boolean;
      branch?: string;
      setupState?: string;
    };
    const result = mockSendEvent.mock.calls
      .map(([event]: [CreateResultEvent]) => event)
      .find(
        (e: CreateResultEvent) =>
          e.type === "create-worktree-result" && e.requestId === "req-report-branch"
      );

    expect(result?.success).toBe(true);
    // Not the requested name: the host suffixed past the collision.
    expect(result?.branch).toBe("feature/foo-2");
    // The tail has started by the time the result is sent, so this is the
    // contract value rather than merely "something".
    expect(result?.setupState).toBe("running");
  });

  it("does not wedge retries when a project declares no setup commands", async () => {
    // `retryLifecycleSetup` pre-stamps `lifecycleStatus: running` so a second
    // concurrent request is rejected — and the lifecycle service returns early
    // WITHOUT writing any status when there are no setup commands, so nothing
    // replaced it. The first retry on such a project was therefore the last one
    // it would ever accept: every later attempt hit "Setup is already running".
    vi.spyOn(
      service as unknown as {
        initWorktreeSubmodules: (...args: unknown[]) => Promise<unknown>;
      },
      "initWorktreeSubmodules"
    ).mockResolvedValue({ ok: true });
    await service.createWorktree("req-retry-wedge", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/retry-wedge",
      path: "/test/worktree-retry-wedge",
    });
    await flushAsyncTail();

    const worktreeId = path.resolve("/test/worktree-retry-wedge");
    (service as unknown as { projectRootPath: string }).projectRootPath = "/test/root";
    // The no-setup-commands path: returns without writing a lifecycle status.
    vi.spyOn(service["lifecycleService"], "runLifecycleSetup").mockResolvedValue({
      shouldProvision: false,
      needsApproval: false,
    });

    await service.retryLifecycleSetup(worktreeId);
    expect(service["monitors"].get(worktreeId)?.setupStatus?.state).toBe("ready");
    // The load-bearing assertion: a second retry must still be accepted, and
    // the successful no-command path settles as `success` rather than merely
    // "not running" — which `undefined` or `failed` would also satisfy.
    expect(service["monitors"].get(worktreeId)?.lifecycleStatus?.state).toBe("success");
    await expect(service.retryLifecycleSetup(worktreeId)).resolves.toBeUndefined();
  });

  it("does not let a tail outliving its worktree stamp the replacement", async () => {
    // Worktree ids are paths, and delete-then-recreate at the same path is a
    // supported workflow — so an id alone does not identify an incarnation. A
    // tail still running for a removed worktree would otherwise write its
    // `running`/`failed`/`ready` onto the fresh monitor that took its place,
    // reporting the dead worktree's setup outcome as the live one's.
    let releaseCopy: (() => void) | undefined;
    vi.spyOn(service["lifecycleService"], "copyDaintreeDir").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseCopy = resolve;
        })
    );

    await service.createWorktree("req-reincarnation", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/reincarnate",
      path: "/test/worktree-reincarnate",
    });
    await flushAsyncTail();

    const worktreeId = path.resolve("/test/worktree-reincarnate");
    const original = service["monitors"].get(worktreeId);
    expect(original).toBeTruthy();

    // Stand in a NEW incarnation at the same id, as a delete-then-recreate
    // would, and give it a fresh setup status of its own.
    const replacement = {
      ...original,
      generation: (original?.generation ?? 0) + 1,
      setupStatus: { state: "pending" as const, startedAt: 1 },
      setSetupStatus(next: unknown) {
        (this as { setupStatus: unknown }).setupStatus = next;
      },
    };
    service["monitors"].set(worktreeId, replacement as never);

    releaseCopy?.();
    await flushAsyncTail();

    // The old tail ran to completion and wrote nothing onto the replacement.
    expect(replacement.setupStatus).toEqual({ state: "pending", startedAt: 1 });
  });

  it("does not coalesce two creates that ask for different collision policies", async () => {
    // Coalescing means "these two callers asked for the same thing, so one
    // answer serves both". A `collisionPolicy: "error"` caller handed another
    // caller's suffixed success got the exact outcome it asked to be refused.
    const keyOf = (options: Record<string, unknown>) =>
      (
        service as unknown as {
          getCreateWorktreeInFlightKey: (root: string, o: unknown) => string;
        }
      ).getCreateWorktreeInFlightKey("/test/root", options);

    const base = { baseBranch: "main", newBranch: "feature/foo", path: "/test/wt" };
    expect(keyOf({ ...base, collisionPolicy: "error" })).not.toBe(keyOf(base));
    expect(keyOf({ ...base, submoduleInit: "all" })).not.toBe(keyOf(base));
    // `baseBranch` decides the commit the worktree is created AT, and was
    // missing from the key entirely.
    expect(keyOf({ ...base, baseBranch: "release" })).not.toBe(keyOf(base));
    expect(keyOf({ ...base, useExistingBranch: true })).not.toBe(keyOf(base));
    expect(keyOf({ ...base, fromRemote: true })).not.toBe(keyOf(base));
    expect(keyOf({ ...base, worktreeMode: "remote-worker" })).not.toBe(keyOf(base));
    expect(keyOf({ ...base, sourcePrNumber: 7 })).not.toBe(keyOf(base));
    // A fresh-base caller handed the answer of a create that skipped the fetch
    // would start from exactly the stale commit it asked to avoid.
    expect(keyOf({ ...base, fetchBase: true })).not.toBe(keyOf(base));
  });

  it("still coalesces two identical creates, including explicit defaults", async () => {
    // The case coalescing exists for: an omitted flag and an explicit `false`
    // are the same request, and over-keying would spawn two real `git worktree
    // add` runs for one user action.
    const keyOf = (options: Record<string, unknown>) =>
      (
        service as unknown as {
          getCreateWorktreeInFlightKey: (root: string, o: unknown) => string;
        }
      ).getCreateWorktreeInFlightKey("/test/root", options);

    const base = { baseBranch: "main", newBranch: "feature/foo", path: "/test/wt" };
    expect(
      keyOf({
        ...base,
        fromRemote: false,
        useExistingBranch: false,
        collisionPolicy: "suffix",
        submoduleInit: "inherit",
        provisionResource: false,
        worktreeMode: "local",
        fetchBase: false,
      })
    ).toBe(keyOf(base));
    // Whitespace around the branch name is not a different request either.
    expect(keyOf({ ...base, newBranch: "  feature/foo  " })).toBe(keyOf(base));
  });

  it("records which stage failed when the tail throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(service["lifecycleService"], "copyDaintreeDir").mockRejectedValueOnce(
      new Error("copyDaintreeDir exploded")
    );

    await service.createWorktree("req-setup-failed", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/setup-failed",
      path: "/test/worktree-setup-failed",
    });
    await flushAsyncTail();

    const status = service["monitors"].get(
      path.resolve("/test/worktree-setup-failed")
    )?.setupStatus;
    expect(status?.state).toBe("failed");
    // The stage in flight when it threw, so a caller knows the tree may lack
    // its project config rather than merely having skipped a setup script.
    expect(status?.stage).toBe("copy-config");
    expect(status?.error).toContain("copyDaintreeDir exploded");
    warnSpy.mockRestore();
  });

  it("bounds the failure text it puts on every snapshot", async () => {
    // This field rides worktree listings into model context. `lifecycleStatus`
    // carries up to 8 KiB of raw command output and stays where it is.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(service["lifecycleService"], "copyDaintreeDir").mockRejectedValueOnce(
      new Error("x".repeat(5000))
    );

    await service.createWorktree("req-setup-long", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/setup-long",
      path: "/test/worktree-setup-long",
    });
    await flushAsyncTail();

    const status = service["monitors"].get(path.resolve("/test/worktree-setup-long"))?.setupStatus;
    // Exactly the bound, and the retained text is the START of the message —
    // `<= 200` would also pass for a truncation to one character, which loses
    // the part a reader needs.
    expect(status?.error?.length).toBe(200);
    expect(status?.error?.startsWith("Submodule")).toBe(false);
    expect(status?.error).toContain("x".repeat(50));
    warnSpy.mockRestore();
  });

  it("reuses a stale local branch (no -b) when it exists locally and is not checked out in any worktree", async () => {
    // #6463 regression guard: a leftover local branch from a previously
    // deleted worktree must not poison the next create. Reuse semantics
    // (`git worktree add <path> <branch>`) preserve the user's chosen name.
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "bugfix/issue-6463"],
      current: "main",
      branches: {},
      detached: false,
    });
    // The optimistic `-b` add fails with git's stale-branch error; the
    // worktree list shows only main checked out, so the stale
    // bugfix/issue-6463 branch has no live worktree.
    mockCollidingAdd(mockSimpleGit.raw, "bugfix/issue-6463", [
      "worktree /test/root",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
    ]);

    await service.createWorktree("req-stale-reuse", "/test/root", {
      baseBranch: "main",
      newBranch: "bugfix/issue-6463",
      path: "/test/worktree-reuse",
    });

    // Recovery is failure-driven: the FIRST add must be the optimistic -b
    // attempt (a reintroduced pre-flight would issue the reuse form first).
    const addCalls = mockSimpleGit.raw.mock.calls.filter(
      (call) => call[0][0] === "worktree" && call[0][1] === "add"
    );
    expect(addCalls[0]![0]).toEqual([
      "worktree",
      "add",
      "-b",
      "bugfix/issue-6463",
      "--no-track",
      "--end-of-options",
      "/test/worktree-reuse",
      "main",
    ]);
    // No -b — reuse path, like the explicit useExistingBranch caller.
    expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
      "worktree",
      "add",
      "--end-of-options",
      "/test/worktree-reuse",
      "bugfix/issue-6463",
    ]);

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-stale-reuse",
        success: true,
      })
    );
  });

  it("suffixes branch name when it exists locally and is already checked out in another worktree", async () => {
    // #6463: branch is live in another worktree → cannot reuse, must
    // generate a unique suffix and create with -b.
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "feature/foo"],
      current: "main",
      branches: {},
      detached: false,
    });
    mockCollidingAdd(mockSimpleGit.raw, "feature/foo", [
      "worktree /test/root",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /test/foo-existing",
      "HEAD def456",
      "branch refs/heads/feature/foo",
      "",
    ]);

    await service.createWorktree("req-checked-out", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-foo",
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
      "worktree",
      "add",
      "-b",
      "feature/foo-2",
      "--no-track",
      "--end-of-options",
      "/test/worktree-foo",
      "main",
    ]);

    // Emitted worktree carries the suffixed branch name, not the original.
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "worktree-update",
        worktree: expect.objectContaining({ branch: "feature/foo-2" }),
      })
    );
  });

  it("picks the next free suffix past existing -2/-3 collisions", async () => {
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "feature/foo", "feature/foo-2", "feature/foo-3"],
      current: "main",
      branches: {},
      detached: false,
    });
    // feature/foo is live; feature/foo-2 and feature/foo-3 are stale local
    // branches but the requested name is feature/foo (live), so we must
    // suffix past every existing local name.
    mockCollidingAdd(mockSimpleGit.raw, "feature/foo", [
      "worktree /test/root",
      "HEAD abc",
      "branch refs/heads/main",
      "",
      "worktree /test/foo-live",
      "HEAD def",
      "branch refs/heads/feature/foo",
      "",
    ]);

    await service.createWorktree("req-suffix-skip", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-foo-new",
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
      "worktree",
      "add",
      "-b",
      "feature/foo-4",
      "--no-track",
      "--end-of-options",
      "/test/worktree-foo-new",
      "main",
    ]);
  });

  it("falls through to the suffix path when the worktree-list probe fails", async () => {
    // #6463 critical edge case: the porcelain probe must NOT mask "branch is
    // live elsewhere" as "stale and reusable". When git rejects the probe
    // (e.g., .git lock contention under bulk creation), the safer move is to
    // suffix the branch and create fresh, not reuse a possibly-live ref.
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "feature/foo"],
      current: "main",
      branches: {},
      detached: false,
    });
    mockCollidingAdd(
      mockSimpleGit.raw,
      "feature/foo",
      new Error("fatal: unable to read .git/index")
    );

    await service.createWorktree("req-list-failed", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-foo-fail",
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
      "worktree",
      "add",
      "-b",
      "feature/foo-2",
      "--no-track",
      "--end-of-options",
      "/test/worktree-foo-fail",
      "main",
    ]);
  });

  it("keeps --track when the new branch IS the remote base's counterpart", async () => {
    // The PR-mode shape, and the only one where tracking states a truth:
    // `topic` tracking `origin/topic` is what ahead/behind counts are for.
    await service.createWorktree("req-track-counterpart", "/test/root", {
      baseBranch: "origin/feature/login",
      newBranch: "feature/login",
      path: "/test/worktree-track",
      fromRemote: true,
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
      "worktree",
      "add",
      "-b",
      "feature/login",
      "--track",
      "--end-of-options",
      "/test/worktree-track",
      "origin/feature/login",
    ]);
  });

  it("splits the base at a slash-bearing remote's real boundary", async () => {
    // `team/fork/topic` is `topic` on the remote `team/fork`. Splitting at the
    // first slash would read it as `fork/topic` and refuse to track a branch
    // that genuinely is its counterpart.
    mockSimpleGit.getRemotes.mockResolvedValueOnce([
      { name: "team/fork", refs: { fetch: "url", push: "url" } },
    ]);

    await service.createWorktree("req-slash-remote", "/test/root", {
      baseBranch: "team/fork/topic",
      newBranch: "topic",
      path: "/test/worktree-slash",
      fromRemote: true,
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)![4]).toBe("--track");
  });

  it("does not track a local base branch even when fromRemote is set", async () => {
    // `fromRemote` is the caller's claim, not a fact. A base that no remote
    // prefixes is a local ref, and `--track` against a local ref is exactly
    // what `--no-track` exists to prevent under branch.autoSetupMerge=always.
    await service.createWorktree("req-local-base-fromremote", "/test/root", {
      baseBranch: "main",
      newBranch: "topic",
      path: "/test/worktree-localbase",
      fromRemote: true,
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)![4]).toBe("--no-track");
  });

  it("does not track when the repository has no remotes at all", async () => {
    // With no remote table, `origin/topic` cannot be a remote ref — so the
    // base is a local branch literally named `origin/topic`.
    mockSimpleGit.getRemotes.mockResolvedValueOnce([]);

    await service.createWorktree("req-no-remotes", "/test/root", {
      baseBranch: "origin/topic",
      newBranch: "topic",
      path: "/test/worktree-noremotes-repo",
      fromRemote: true,
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)![4]).toBe("--no-track");
  });

  it("degrades to --no-track when the remote table cannot be read", async () => {
    // Without remote names the ref cannot be split at a boundary git agrees
    // with, so the counterpart question has no answer. Not tracking is the
    // recoverable direction — `git push -u` sets the right upstream later,
    // whereas a wrong one has to be noticed first.
    mockSimpleGit.getRemotes.mockRejectedValueOnce(new Error("git remote failed"));

    await service.createWorktree("req-remotes-unreadable", "/test/root", {
      baseBranch: "origin/feature/login",
      newBranch: "feature/login",
      path: "/test/worktree-noremotes",
      fromRemote: true,
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)![4]).toBe("--no-track");
  });

  it("suffixes (not reuses) when fromRemote=true and the local branch already exists", async () => {
    // Reusing a stale local branch would pin the worktree to whatever commit
    // that branch was left at instead of origin's current tip, so PR mode
    // always suffixes. The suffixed name is not `origin/pr-9999-feature`'s
    // counterpart, so the retry drops to --no-track (asserted below).
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "pr-9999-feature"],
      current: "main",
      branches: {},
      detached: false,
    });
    // pr-9999-feature is NOT checked out — would normally trigger reuse,
    // but fromRemote suppresses that.
    mockCollidingAdd(mockSimpleGit.raw, "pr-9999-feature", [
      "worktree /test/root",
      "HEAD abc",
      "branch refs/heads/main",
      "",
    ]);

    await service.createWorktree("req-fromremote-stale", "/test/root", {
      baseBranch: "origin/pr-9999-feature",
      newBranch: "pr-9999-feature",
      path: "/test/worktree-pr",
      fromRemote: true,
    });

    // Failure-driven: the optimistic add for the original name runs first and
    // tracks, because `pr-9999-feature` IS `origin/pr-9999-feature`'s local
    // counterpart. The suffixed retry is not — `pr-9999-feature-2` tracking
    // `origin/pr-9999-feature` is the same mis-tracking by another route — so
    // the decision is recomputed against the name actually being created.
    const addCalls = mockSimpleGit.raw.mock.calls.filter(
      (call) => call[0][0] === "worktree" && call[0][1] === "add"
    );
    expect(addCalls[0]![0][3]).toBe("pr-9999-feature");
    expect(addCalls[0]![0][4]).toBe("--track");
    expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
      "worktree",
      "add",
      "-b",
      "pr-9999-feature-2",
      "--no-track",
      "--end-of-options",
      "/test/worktree-pr",
      "origin/pr-9999-feature",
    ]);
  });

  it("picks the next free suffix past non-contiguous existing names", async () => {
    // nextAvailableBranchName scans for the maximum existing -N suffix; gaps
    // (e.g., -2 deleted but -10 kept) must not regress to a colliding name.
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "feature/foo", "feature/foo-10"],
      current: "main",
      branches: {},
      detached: false,
    });
    mockCollidingAdd(mockSimpleGit.raw, "feature/foo", [
      "worktree /test/root",
      "HEAD abc",
      "branch refs/heads/main",
      "",
      "worktree /test/foo-live",
      "HEAD def",
      "branch refs/heads/feature/foo",
      "",
    ]);

    await service.createWorktree("req-suffix-gap", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-foo-gap",
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)![3]).toBe("feature/foo-11");
  });

  it("escapes regex metacharacters in branch names when computing suffixes", async () => {
    // Branch names like `bugfix/foo(6463)` contain regex metacharacters; without
    // escaping, the suffix scan would miss `bugfix/foo(6463)-2` and reissue it.
    // Parens are valid per git check-ref-format; pre-#7033 the test used `[…]`
    // but `[` is forbidden by check-ref-format and now rejected at the gate.
    mockSimpleGit.branchLocal.mockResolvedValueOnce({
      all: ["main", "bugfix/foo(6463)", "bugfix/foo(6463)-2"],
      current: "main",
      branches: {},
      detached: false,
    });
    mockCollidingAdd(mockSimpleGit.raw, "bugfix/foo(6463)", [
      "worktree /test/root",
      "HEAD abc",
      "branch refs/heads/main",
      "",
      "worktree /test/live",
      "HEAD def",
      "branch refs/heads/bugfix/foo(6463)",
      "",
    ]);

    await service.createWorktree("req-regex-escape", "/test/root", {
      baseBranch: "main",
      newBranch: "bugfix/foo(6463)",
      path: "/test/worktree-regex",
    });

    expect(lastWorktreeAddCall(mockSimpleGit.raw)![3]).toBe("bugfix/foo(6463)-3");
  });

  it("proceeds with the original -b path and zero probe spawns when the branch does not exist locally", async () => {
    // Baseline: recovery is failure-driven, so a collision-free create issues
    // exactly one git call — the add itself. Argv must match the issue-mode
    // --no-track contract exactly.
    await service.createWorktree("req-no-collision", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/brand-new",
      path: "/test/worktree-new",
    });

    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "-b",
      "feature/brand-new",
      "--no-track",
      "--end-of-options",
      "/test/worktree-new",
      "main",
    ]);
    // No pre-flight branch listing and no worktree-list probe on the happy
    // path — the old order charged every create a branchLocal spawn.
    expect(mockSimpleGit.branchLocal).not.toHaveBeenCalled();
    const listCall = mockSimpleGit.raw.mock.calls.find(
      (call) => call[0][0] === "worktree" && call[0][1] === "list"
    );
    expect(listCall).toBeUndefined();
  });

  it("surfaces the original add error when branch listing fails during recovery", async () => {
    mockSimpleGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        return Promise.reject(new Error("fatal: a branch named 'feature/foo' already exists"));
      }
      return Promise.resolve(undefined);
    });
    mockSimpleGit.branchLocal.mockRejectedValueOnce(new Error("fatal: bad repo"));

    await service.createWorktree("req-recovery-blind", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-foo-blind",
    });

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-recovery-blind",
        success: false,
        error: "fatal: a branch named 'feature/foo' already exists",
      })
    );
    // Only the single failed add — no reuse/suffix retries were attempted.
    const addCalls = mockSimpleGit.raw.mock.calls.filter(
      (call) => call[0][0] === "worktree" && call[0][1] === "add"
    );
    expect(addCalls).toHaveLength(1);
  });

  it("refuses a colliding branch outright under collisionPolicy 'error'", async () => {
    // The renderer cannot implement either policy: checking a name reserves
    // nothing, and the name can be claimed between the check and the create.
    // Collision detection rides the atomic `worktree add` failure here, so this
    // is the only place the policy can be honoured.
    mockSimpleGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        return Promise.reject(new Error("fatal: a branch named 'feature/foo' already exists"));
      }
      return Promise.resolve(undefined);
    });

    await service.createWorktree("req-collision-error", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-foo-strict",
      collisionPolicy: "error",
    });

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-collision-error",
        success: false,
        error: expect.stringContaining('collisionPolicy is "error"'),
      })
    );
    // The whole point: no suffixed branch and no reuse of a stale one. The
    // failed add is atomic, so exactly one add was attempted and nothing was
    // created to unwind.
    const addCalls = mockSimpleGit.raw.mock.calls.filter(
      (call) => call[0][0] === "worktree" && call[0][1] === "add"
    );
    expect(addCalls).toHaveLength(1);
  });

  describe("index refresh after create (#16679)", () => {
    let INDEX_REFRESH_DELAY_MS: number;

    beforeEach(async () => {
      ({ INDEX_REFRESH_DELAY_MS } = await import("../indexRefresh.js"));
      // setImmediate stays real for flushAsyncTail.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // Monitors from earlier tests are never stopped, so their refreshes can
    // land here too; each test counts only its own worktree's.
    const refreshesOf = (worktreePath: string) =>
      mockRefreshWorktreeIndex.mock.calls.filter(([calledPath]) => calledPath === worktreePath);

    type SentEvent = { type: string; requestId?: string; success?: boolean };
    const sentEvents = (): SentEvent[] =>
      mockSendEvent.mock.calls.map((call: unknown[]) => call[0] as SentEvent);
    const resultsFor = (requestId: string) =>
      sentEvents().filter(
        (event) => event.type === "create-worktree-result" && event.requestId === requestId
      );

    async function create(name: string): Promise<string> {
      const worktreePath = path.resolve(`/test/worktree-${name}`);
      await service.createWorktree(`req-${name}`, "/test/root", {
        baseBranch: "main",
        newBranch: `feature/${name}`,
        path: worktreePath,
      });
      return worktreePath;
    }

    it("refreshes the new worktree's index after the result goes out, while setup still runs", async () => {
      let releaseCopy!: () => void;
      vi.spyOn(service["lifecycleService"], "copyDaintreeDir").mockImplementation(
        () => new Promise<void>((resolve) => (releaseCopy = resolve))
      );
      const resultsSeenByRefresh: SentEvent[][] = [];
      mockRefreshWorktreeIndex.mockImplementation(async (calledPath: string) => {
        if (calledPath === path.resolve("/test/worktree-index-refresh")) {
          resultsSeenByRefresh.push(resultsFor("req-index-refresh"));
        }
      });

      const worktreePath = await create("index-refresh");
      expect(refreshesOf(worktreePath)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS);
      expect(refreshesOf(worktreePath)).toEqual([[worktreePath, undefined, expect.any(Function)]]);
      expect(resultsSeenByRefresh).toEqual([[expect.objectContaining({ success: true })]]);
      expect(service["monitors"].get(worktreePath)?.setupStatus?.state).toBe("running");

      releaseCopy();
      await flushAsyncTail();
    });

    it("refreshes nothing for a create that failed", async () => {
      mockSimpleGit.raw.mockRejectedValue(new Error("fatal: invalid reference: main"));

      const worktreePath = await create("index-refresh-failed");
      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS * 4);

      expect(refreshesOf(worktreePath)).toHaveLength(0);
    });

    it("skips a worktree removed before the refresh comes due", async () => {
      const worktreePath = await create("index-refresh-removed");

      service["removeMonitor"](worktreePath);
      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS * 4);

      expect(refreshesOf(worktreePath)).toHaveLength(0);
    });

    it("skips a worktree recreated at the same path before the refresh comes due", async () => {
      const worktreePath = await create("index-refresh-replaced");
      const original = service["monitors"].get(worktreePath);
      service["monitors"].set(worktreePath, {
        ...original,
        generation: (original?.generation ?? 0) + 1,
      } as never);

      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS * 4);

      expect(refreshesOf(worktreePath)).toHaveLength(0);
    });

    it("skips it once the service is disposed", async () => {
      const worktreePath = await create("index-refresh-disposed");

      service.dispose();
      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS * 4);

      expect(refreshesOf(worktreePath)).toHaveLength(0);
    });

    it("waits while the host is backgrounded and runs after it resumes", async () => {
      const worktreePath = await create("index-refresh-paused");

      service.pause();
      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS * 4);
      expect(refreshesOf(worktreePath)).toHaveLength(0);

      service.resume();
      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS);
      expect(refreshesOf(worktreePath)).toHaveLength(1);
    });

    it("swallows a held index.lock: one result, and nothing surfaces the failure", async () => {
      mockRefreshWorktreeIndex.mockRejectedValue(
        new Error(
          "fatal: Unable to create 'C:/test/root/.git/worktrees/x/index.lock': File exists."
        )
      );

      const worktreePath = await create("index-refresh-locked");
      await vi.advanceTimersByTimeAsync(INDEX_REFRESH_DELAY_MS * 4);
      await flushAsyncTail();

      expect(refreshesOf(worktreePath)).toHaveLength(1);
      expect(resultsFor("req-index-refresh-locked")).toEqual([
        expect.objectContaining({ success: true }),
      ]);
      expect(sentEvents().filter((event) => JSON.stringify(event).includes("index.lock"))).toEqual(
        []
      );
    });
  });

  describe("fetchBase (#15733)", () => {
    const FETCHED = "b".repeat(40);

    function spyFetch() {
      return vi.spyOn(service["fetchCoordinator"], "fetchRefCommit");
    }

    it("fetches a remote base before anything is created and adds from the fetched commit", async () => {
      const fetchSpy = spyFetch().mockResolvedValue(FETCHED);
      const pendingSpy = vi.spyOn(service["topologyWatcher"], "markPendingCreate");

      await service.createWorktree("req-fresh", "/test/root", {
        baseBranch: "origin/main",
        newBranch: "topic",
        path: "/test/worktree-fresh",
        fromRemote: true,
        fetchBase: true,
      });

      expect(fetchSpy).toHaveBeenCalledWith({
        cwd: "/test/root",
        remote: "origin",
        sourceRef: "refs/heads/main",
        trackingRef: "refs/remotes/origin/main",
        timeoutMs: expect.any(Number),
      });
      // The commit, not the ref, and never tracked: a ref could move between the
      // fetch and the add, and git can't set up tracking from a commit.
      expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
        "worktree",
        "add",
        "-b",
        "topic",
        "--no-track",
        "--end-of-options",
        "/test/worktree-fresh",
        FETCHED,
      ]);
      const fetchOrder = fetchSpy.mock.invocationCallOrder[0]!;
      expect(fetchOrder).toBeLessThan(pendingSpy.mock.invocationCallOrder[0]!);
      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "create-worktree-result",
          requestId: "req-fresh",
          success: true,
          branch: "topic",
          startCommit: FETCHED,
        })
      );
    });

    it("fetches a local base from its own upstream, whatever remote and name that is", async () => {
      const fetchSpy = spyFetch().mockResolvedValue(FETCHED);
      mockSimpleGit.getRemotes.mockResolvedValueOnce([
        { name: "origin", refs: { fetch: "url", push: "url" } },
        { name: "fork", refs: { fetch: "url", push: "url" } },
      ]);
      mockSimpleGit.raw.mockImplementation((args: string[]) => {
        if (args[0] === "for-each-ref") {
          return Promise.resolve(
            "refs/heads/develop\0refs/remotes/fork/release\0fork\0refs/heads/release\n"
          );
        }
        return Promise.resolve(undefined);
      });

      await service.createWorktree("req-fresh-local", "/test/root", {
        baseBranch: "develop",
        newBranch: "topic",
        path: "/test/worktree-fresh-local",
        fetchBase: true,
      });

      expect(fetchSpy).toHaveBeenCalledWith({
        cwd: "/test/root",
        remote: "fork",
        sourceRef: "refs/heads/release",
        trackingRef: "refs/remotes/fork/release",
        timeoutMs: expect.any(Number),
      });
      expect(lastWorktreeAddCall(mockSimpleGit.raw)?.at(-1)).toBe(FETCHED);
    });

    it.each([
      [
        "only a branch nested under it",
        "refs/heads/develop/old\0refs/remotes/origin/develop/old\0origin\0refs/heads/develop/old\n",
      ],
      ["nothing at all", ""],
    ])("refuses a local base when the listing has %s, before fetching", async (_label, listing) => {
      const fetchSpy = spyFetch();
      mockSimpleGit.raw.mockImplementation((args: string[]) =>
        Promise.resolve(args[0] === "for-each-ref" ? listing : undefined)
      );

      await service.createWorktree("req-fresh-no-local", "/test/root", {
        baseBranch: "develop",
        newBranch: "topic",
        path: "/test/worktree-fresh-no-local",
        fetchBase: true,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(lastWorktreeAddCall(mockSimpleGit.raw)).toBeUndefined();
      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "create-worktree-result",
          success: false,
          error: expect.stringContaining("it isn't a local branch"),
        })
      );
    });

    it("never tracks, even when the new branch is the remote base's counterpart", async () => {
      // Without a fresh base this exact shape emits `--track` (see "keeps
      // --track when the new branch IS the remote base's counterpart").
      spyFetch().mockResolvedValue(FETCHED);

      await service.createWorktree("req-fresh-counterpart", "/test/root", {
        baseBranch: "origin/topic",
        newBranch: "topic",
        path: "/test/worktree-fresh-counterpart",
        fromRemote: true,
        fetchBase: true,
      });

      expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
        "worktree",
        "add",
        "-b",
        "topic",
        "--no-track",
        "--end-of-options",
        "/test/worktree-fresh-counterpart",
        FETCHED,
      ]);
    });

    it("fails with the fetch's reason, secrets scrubbed, and creates nothing", async () => {
      const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
      spyFetch().mockRejectedValue(
        new Error(`fatal: unable to access 'https://x:${token}@github.com/o/r.git/': 403`)
      );
      const pendingSpy = vi.spyOn(service["topologyWatcher"], "markPendingCreate");

      await service.createWorktree("req-fresh-fail", "/test/root", {
        baseBranch: "origin/main",
        newBranch: "topic",
        path: "/test/worktree-fresh-fail",
        fromRemote: true,
        fetchBase: true,
      });

      const events: Array<{ type: string; requestId?: string; error?: string }> =
        mockSendEvent.mock.calls.map((call: unknown[]) => call[0]);
      const result = events.find((event) => event.type === "create-worktree-result");
      expect(result).toMatchObject({ requestId: "req-fresh-fail", success: false });
      expect(result?.error).toContain("Couldn't fetch base 'origin/main' from 'origin'");
      expect(result?.error).toContain("unable to access");
      expect(result?.error).not.toContain(token);
      expect(lastWorktreeAddCall(mockSimpleGit.raw)).toBeUndefined();
      expect(pendingSpy).not.toHaveBeenCalled();
      // The stage is named before the fetch it covers, not once it settles.
      expect(events.filter((event) => event.type === "worktree-create-progress")).toEqual([
        expect.objectContaining({ progress: { stage: "fetching" } }),
      ]);
    });

    it("refuses a remote base that names no configured remote, without fetching", async () => {
      const fetchSpy = spyFetch();

      await service.createWorktree("req-fresh-unknown", "/test/root", {
        baseBranch: "upstream/main",
        newBranch: "topic",
        path: "/test/worktree-fresh-unknown",
        fromRemote: true,
        fetchBase: true,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "create-worktree-result",
          success: false,
          error: expect.stringContaining(
            "doesn't name a branch on any of this repository's remotes"
          ),
        })
      );
      expect(lastWorktreeAddCall(mockSimpleGit.raw)).toBeUndefined();
    });

    it("refuses fetchBase beside useExistingBranch before fetching anything", async () => {
      const fetchSpy = spyFetch();

      await service.createWorktree("req-fresh-reuse", "/test/root", {
        baseBranch: "topic",
        newBranch: "topic",
        path: "/test/worktree-fresh-reuse",
        useExistingBranch: true,
        fetchBase: true,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "create-worktree-result",
          success: false,
          error: expect.stringContaining("can't be combined with useExistingBranch"),
        })
      );
    });

    it("suffixes rather than reusing an unchecked-out branch, retrying from the fetched commit", async () => {
      spyFetch().mockResolvedValue(FETCHED);
      mockSimpleGit.branchLocal.mockResolvedValueOnce({
        all: ["main", "topic"],
        current: "main",
        branches: {},
        detached: false,
      });
      // `topic` is checked out nowhere, which without a fresh base means reuse.
      mockCollidingAdd(mockSimpleGit.raw, "topic", [
        "worktree /test/root",
        "HEAD abc",
        "branch refs/heads/main",
        "",
      ]);
      const colliding = mockSimpleGit.raw.getMockImplementation()!;
      mockSimpleGit.raw.mockImplementation((args: string[]) =>
        args[0] === "for-each-ref"
          ? Promise.resolve("refs/heads/main\0refs/remotes/origin/main\0origin\0refs/heads/main\n")
          : colliding(args)
      );

      await service.createWorktree("req-fresh-collide", "/test/root", {
        baseBranch: "main",
        newBranch: "topic",
        path: "/test/worktree-fresh-collide",
        fromRemote: false,
        fetchBase: true,
      });

      expect(lastWorktreeAddCall(mockSimpleGit.raw)).toEqual([
        "worktree",
        "add",
        "-b",
        "topic-2",
        "--no-track",
        "--end-of-options",
        "/test/worktree-fresh-collide",
        FETCHED,
      ]);
      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "create-worktree-result",
          success: true,
          branch: "topic-2",
          startCommit: FETCHED,
        })
      );
    });

    it("hands a coalesced duplicate the same start commit", async () => {
      const fetchSpy = spyFetch().mockResolvedValue(FETCHED);
      const options = {
        baseBranch: "origin/main",
        newBranch: "topic",
        path: "/test/worktree-fresh-dup",
        fromRemote: true,
        fetchBase: true,
      };

      await Promise.all([
        service.createWorktree("req-dup-a", "/test/root", options),
        service.createWorktree("req-dup-b", "/test/root", options),
      ]);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      for (const requestId of ["req-dup-a", "req-dup-b"]) {
        expect(mockSendEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "create-worktree-result",
            requestId,
            success: true,
            startCommit: FETCHED,
          })
        );
      }
    });
  });

  it("ignores collisionPolicy on a reuse, because reuse is not a collision", async () => {
    // `CreateWorktreeOptions` documents this: the policy is about creating a
    // branch that turns out to exist, and `useExistingBranch` is a request to
    // check out one that is SUPPOSED to exist. Rejecting that as a collision
    // would make the two options impossible to combine, which the managed
    // creator relies on for its pull-request mode.
    await service.createWorktree("req-reuse-strict", "/test/root", {
      baseBranch: "feature/foo",
      newBranch: "feature/foo",
      path: "/test/worktree-reuse-strict",
      useExistingBranch: true,
      collisionPolicy: "error",
    });

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-reuse-strict",
        success: true,
        // The exact branch, unsuffixed.
        branch: "feature/foo",
      })
    );
    // The reuse form: `worktree add <path> <branch>` with no `-b`, and no
    // collision recovery to run because the add never failed.
    const addCalls = mockSimpleGit.raw.mock.calls
      .filter((call) => call[0][0] === "worktree" && call[0][1] === "add")
      .map((call) => call[0] as string[]);
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0]).not.toContain("-b");
    expect(addCalls[0]).toEqual([
      "worktree",
      "add",
      "--end-of-options",
      "/test/worktree-reuse-strict",
      "feature/foo",
    ]);
  });

  it("does not run branch-collision recovery for non-collision add failures", async () => {
    // `worktree add` reports an existing target *path* with a similar
    // "already exists" phrase; that must surface as-is, not trigger the
    // stale-branch recovery.
    mockSimpleGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        return Promise.reject(new Error("fatal: '/test/worktree-dup' already exists"));
      }
      return Promise.resolve(undefined);
    });

    await service.createWorktree("req-path-exists", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/worktree-dup",
    });

    expect(mockSimpleGit.branchLocal).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-path-exists",
        success: false,
        error: "fatal: '/test/worktree-dup' already exists",
      })
    );
  });

  it("runs concurrent distinct creates on the same root strictly one at a time", async () => {
    // The per-root create queue is what lets the IPC rate limit grant a burst
    // allowance: git adds must never overlap on one repo (#5098), enforced
    // structurally here rather than by wall-clock pacing.
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mockSimpleGit.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        order.push(`add:${args[3]}`);
        if (args[3] === "serial-a") await firstGate;
      }
      return undefined;
    });

    const first = service.createWorktree("req-serial-1", "/test/root", {
      baseBranch: "main",
      newBranch: "serial-a",
      path: "/test/worktree-serial-a",
    });
    const second = service.createWorktree("req-serial-2", "/test/root", {
      baseBranch: "main",
      newBranch: "serial-b",
      path: "/test/worktree-serial-b",
    });

    for (let i = 0; i < 25 && order.length === 0; i++) {
      await flushAsyncTail();
    }
    // First add is in flight (gated); the second create must not have
    // started its git work.
    expect(order).toEqual(["add:serial-a"]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["add:serial-a", "add:serial-b"]);

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-serial-1",
        success: true,
      })
    );
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-serial-2",
        success: true,
      })
    );
  });

  it("keeps serving creates after a failed create earlier in the queue", async () => {
    mockSimpleGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add" && args[3] === "fail-first") {
        return Promise.reject(new Error("fatal: could not create work tree dir"));
      }
      return Promise.resolve(undefined);
    });

    await service.createWorktree("req-fail-first", "/test/root", {
      baseBranch: "main",
      newBranch: "fail-first",
      path: "/test/worktree-fail-first",
    });
    await service.createWorktree("req-after-fail", "/test/root", {
      baseBranch: "main",
      newBranch: "after-fail",
      path: "/test/worktree-after-fail",
    });

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-fail-first",
        success: false,
      })
    );
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-after-fail",
        success: true,
      })
    );
  });

  it("rejects empty newBranch before invoking git (#7033)", async () => {
    await service.createWorktree("req-empty", "/test/root", {
      baseBranch: "main",
      newBranch: "",
      path: "/test/worktree-empty",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-empty",
        success: false,
        error: expect.stringMatching(/empty/i),
      })
    );
  });

  it("rejects git-invalid branch names before invoking git (#7033)", async () => {
    await service.createWorktree("req-head", "/test/root", {
      baseBranch: "main",
      newBranch: "HEAD",
      path: "/test/worktree-head",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-head",
        success: false,
        error: expect.stringContaining("HEAD"),
      })
    );
  });

  it("creates the parent directory when it does not exist", async () => {
    // Nested under the repo's parent boundary (/test) so the containment gate
    // passes; the parent (/test/sub) is the not-yet-existing dir under test.
    const expectedWorktreePath = path.resolve("/test/sub/worktree");
    const fsModule = await import("fs");
    const fsPromisesModule = await import("fs/promises");
    vi.mocked(fsModule.existsSync).mockReturnValueOnce(false);

    await service.createWorktree("req-no-parent", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "/test/sub/worktree",
    });

    expect(fsPromisesModule.mkdir).toHaveBeenCalledWith(path.dirname(expectedWorktreePath), {
      recursive: true,
    });
    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "-b",
      "feature/foo",
      "--no-track",
      "--end-of-options",
      "/test/sub/worktree",
      "main",
    ]);
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-no-parent",
        success: true,
        worktreeId: expectedWorktreePath,
      })
    );
  });

  it("validates branch name even when useExistingBranch is true (#7033)", async () => {
    // The pre-flight gate must run unconditionally; useExistingBranch is just
    // the create-strategy switch. A reuse caller passing 'HEAD' must still be
    // rejected before reaching git.
    await service.createWorktree("req-existing-head", "/test/root", {
      baseBranch: "main",
      newBranch: "HEAD",
      path: "/test/worktree-existing-head",
      useExistingBranch: true,
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-existing-head",
        success: false,
        error: expect.stringContaining("HEAD"),
      })
    );
  });

  it("creates the rootPath-resolved parent directory for a relative path", async () => {
    // Programmatic callers (MCP, recipes) may pass a relative `path`. The
    // mkdir target must be the rootPath-resolved parent, not process.cwd.
    // The source uses `path.resolve(rootPath, relPath)`, which on Windows
    // turns "/test/root" into a drive-rooted absolute path; build the
    // expected parent the same way so the assertion stays cross-platform.
    const expectedParent = path.resolve("/test/root", "worktrees");
    const fsModule = await import("fs");
    const fsPromisesModule = await import("fs/promises");
    const existsSyncMock = vi.mocked(fsModule.existsSync);
    existsSyncMock.mockImplementationOnce((p: unknown) => {
      // Only return false for the expected resolved parent; other lookups
      // (none in this test, but defensive) default to true.
      return p !== expectedParent;
    });

    await service.createWorktree("req-relative-path", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/foo",
      path: "worktrees/feat",
    });

    expect(existsSyncMock).toHaveBeenCalledWith(expectedParent);
    expect(fsPromisesModule.mkdir).toHaveBeenCalledWith(expectedParent, { recursive: true });
    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "-b",
      "feature/foo",
      "--no-track",
      "--end-of-options",
      "worktrees/feat",
      "main",
    ]);
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-relative-path",
        success: true,
        worktreeId: path.resolve("/test/root", "worktrees/feat"),
      })
    );
  });

  it("normalizes absolute create paths before registering the new monitor", async () => {
    const basePath = path.resolve("/test/root");
    const rawPath = `${basePath}${path.sep}..${path.sep}worktree-normalized`;
    const expectedPath = path.resolve(basePath, "..", "worktree-normalized");

    await service.createWorktree("req-normalized-absolute", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/normalized",
      path: rawPath,
    });

    expect(mockSimpleGit.raw).toHaveBeenCalledWith([
      "worktree",
      "add",
      "-b",
      "feature/normalized",
      "--no-track",
      "--end-of-options",
      rawPath,
      "main",
    ]);
    expect(waitForPathExists).toHaveBeenCalledWith(
      expectedPath,
      expect.objectContaining({ timeoutMs: 500 })
    );
    expect(service["monitors"].has(expectedPath)).toBe(true);
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-normalized-absolute",
        success: true,
        worktreeId: expectedPath,
      })
    );
  });

  it("rejects an absolute path outside the repository's parent directory (#9154)", async () => {
    await service.createWorktree("req-escape-abs", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/escape",
      path: "/etc/cron.d/evil",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-escape-abs",
        success: false,
        error: expect.stringContaining("parent directory"),
      })
    );
  });

  it("rejects a relative path that traverses outside the parent directory (#9154)", async () => {
    // /test/root + ../../escape resolves to /escape, above the /test boundary.
    await service.createWorktree("req-escape-rel", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/escape-rel",
      path: "../../escape",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-escape-rel",
        success: false,
        error: expect.stringContaining("parent directory"),
      })
    );
  });

  it("rejects a symlinked ancestor that escapes the parent directory (#9154)", async () => {
    // /test/evil is a symlink to /outside; the not-yet-created worktree dir
    // /test/evil/wt therefore really lives at /outside/wt, outside the /test
    // boundary. canonicalizeNearestExisting must resolve the symlink.
    const fsPromisesModule = await import("fs/promises");
    vi.mocked(fsPromisesModule.realpath).mockImplementation((p: any) => {
      const s = String(p);
      if (s === path.resolve("/test/evil/wt")) {
        return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      }
      if (s === path.resolve("/test/evil")) {
        return Promise.resolve(path.resolve("/outside"));
      }
      return Promise.resolve(s);
    });

    await service.createWorktree("req-escape-symlink", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/escape-symlink",
      path: "/test/evil/wt",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-escape-symlink",
        success: false,
        error: expect.stringContaining("parent directory"),
      })
    );
  });

  it("rejects a path equal to the parent-directory boundary itself (#9154)", async () => {
    // path "/test" == dirname("/test/root"); rel === "" must be rejected.
    await service.createWorktree("req-boundary-eq", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/boundary",
      path: "/test",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-boundary-eq",
        success: false,
        error: expect.stringContaining("parent directory"),
      })
    );
  });

  it("propagates a non-ENOENT realpath error instead of degrading containment (#9154)", async () => {
    // EACCES on an existing-but-unreadable segment must fail closed, not be
    // treated as a not-yet-created directory.
    const fsPromisesModule = await import("fs/promises");
    vi.mocked(fsPromisesModule.realpath).mockImplementation((p: any) => {
      const s = String(p);
      if (s === path.resolve("/test/locked/wt")) {
        return Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
      }
      return Promise.resolve(s);
    });

    await service.createWorktree("req-eacces", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/eacces",
      path: "/test/locked/wt",
    });

    expect(mockSimpleGit.raw).not.toHaveBeenCalled();
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-eacces",
        success: false,
        error: expect.stringContaining("EACCES"),
      })
    );
  });

  describe("while the checkout is still running (#18571)", () => {
    const rootPath = path.resolve("/test/root");
    const newPath = path.resolve("/test/worktree-slow");
    const otherPath = path.resolve("/test/worktree-external");
    let listed: string[];
    let finishAdd: {
      resolve: () => void;
      reject: (error: Error) => void;
    } | null;
    let reconcile: ReturnType<typeof vi.fn<(force?: boolean) => void>>;
    let pendingCreate: Promise<void> | null;

    const porcelain = () =>
      [
        `worktree ${rootPath}\nbranch refs/heads/main\n`,
        ...listed.map((p) => `worktree ${p}\nbranch refs/heads/${path.basename(p)}\n`),
      ].join("\n");

    const discover = () => service["discoverAndSyncWorktrees"]();
    const typesFor = (id: string): string[] =>
      mockSendEvent.mock.calls
        .map(([event]: [any]) => event)
        .filter((event: any) => (event.worktree?.id ?? event.worktreeId) === id)
        .map((event: any) => event.type);

    beforeEach(() => {
      listed = [];
      finishAdd = null;
      service["git"] = mockSimpleGit as any;
      service["gitBacked"] = true;
      service["projectRootPath"] = rootPath;
      service["listService"].setGit(mockSimpleGit as any, rootPath);
      reconcile = vi.fn<(force?: boolean) => void>();
      pendingCreate = null;
      service["topologyWatcher"].scheduleReconcile = reconcile;
      // Git registers the worktree first, then spends the rest writing files.
      mockSimpleGit.raw.mockImplementation((args: string[]) => {
        if (args[0] !== "worktree") return Promise.resolve(undefined);
        if (args[1] === "list") return Promise.resolve(porcelain());
        if (args[1] !== "add") return Promise.resolve(undefined);
        listed.push(newPath);
        return new Promise<void>((resolve, reject) => {
          finishAdd = { resolve, reject };
        });
      });
    });

    afterEach(async () => {
      finishAdd?.reject(new Error("test over"));
      await pendingCreate;
      service.dispose();
      vi.useRealTimers();
    });

    // Wrapped, because returning the create itself would wait for it.
    async function startCreate(createPath = newPath): Promise<{ create: Promise<void> }> {
      const create = service.createWorktree("req-slow", rootPath, {
        baseBranch: "main",
        newBranch: "worktree-slow",
        path: createPath,
      });
      pendingCreate = create;
      await vi.waitFor(() => expect(finishAdd).not.toBeNull());
      return { create };
    }

    it("reports nothing for the worktree however long the checkout takes, then registers it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { create } = await startCreate();

      await vi.advanceTimersByTimeAsync(6_000);
      await discover();
      expect(service["monitors"].has(rootPath)).toBe(true);
      expect(service["monitors"].has(newPath)).toBe(false);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await discover();
      expect(typesFor(newPath)).toEqual([]);

      finishAdd!.resolve();
      await create;
      expect(service["monitors"].has(newPath)).toBe(true);
      expect(typesFor(newPath)).toContain("worktree-update");
    });

    it("still picks up worktrees added and removed elsewhere", async () => {
      const { create } = await startCreate();

      listed.push(otherPath);
      await discover();
      expect(service["monitors"].has(otherPath)).toBe(true);

      listed = [newPath];
      await discover();
      expect(service["monitors"].has(otherPath)).toBe(false);
      expect(typesFor(newPath)).toEqual([]);

      finishAdd!.resolve();
      await create;
    });

    it.each(["resolved", "requested"])(
      "recognizes the worktree under a symlinked parent by its %s path",
      async (spelling) => {
        const fsPromisesModule = await import("fs/promises");
        const alias = path.resolve("/test/alias");
        const requested = path.join(alias, "worktree-slow");
        vi.mocked(fsPromisesModule.realpath).mockImplementation((p: any) =>
          String(p) === requested && finishAdd === null
            ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
            : Promise.resolve(String(p).replace(alias, path.resolve("/test")))
        );
        const { create } = await startCreate(requested);
        const listedAs = spelling === "resolved" ? newPath : requested;
        listed = [listedAs];

        await discover();
        expect(typesFor(listedAs)).toEqual([]);

        finishAdd!.reject(new Error("fatal: unable to write file"));
        await create;
        expect(service["creatingWorktrees"].size).toBe(0);
      }
    );

    it.each([
      ["darwin", false],
      ["linux", true],
    ] as const)("on %s, treats another casing as another worktree: %s", async (platform, other) => {
      const original = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...original, value: platform });
      try {
        await startCreate();
        const recased = path.resolve("/test/Worktree-Slow");
        listed = [recased];
        await discover();
        expect(service["monitors"].has(recased)).toBe(other);
      } finally {
        Object.defineProperty(process, "platform", original);
      }
    });

    it("holds the worktree back until the create registers it, not just until git returns", async () => {
      let finishStamp!: () => void;
      stampMocks.write.mockImplementationOnce(
        () => new Promise<void>((resolve) => (finishStamp = resolve))
      );
      const { create } = await startCreate();
      finishAdd!.resolve();
      await vi.waitFor(() => expect(finishStamp).toBeDefined());

      await discover();
      expect(typesFor(newPath)).toEqual([]);

      finishStamp();
      await create;
      expect(service["monitors"].has(newPath)).toBe(true);
    });

    it("lets go of the worktree once it is created", async () => {
      const { create } = await startCreate();
      finishAdd!.resolve();
      await create;

      listed = [];
      await discover();
      expect(service["monitors"].has(newPath)).toBe(false);

      vi.spyOn(service["listService"], "list").mockRejectedValueOnce(new Error("list failed"));
      await expect(discover()).rejects.toThrow("list failed");
      expect(service["listOverlaps"].size).toBe(0);
    });

    it("holds back a list handed straight to syncMonitors", async () => {
      await startCreate();
      const worktrees = await service["listService"].mapToWorktrees(
        await service["listService"].list({ forceRefresh: true })
      );
      await service.syncMonitors(worktrees, null, "main", undefined, true);
      expect(service["monitors"].has(rootPath)).toBe(true);
      expect(service["monitors"].has(newPath)).toBe(false);
    });

    it("stays held back when a second create for the path is refused", async () => {
      await startCreate();
      const running = finishAdd!;
      finishAdd = null;
      const second = service.createWorktree("req-second", path.resolve("/test/linked-root"), {
        baseBranch: "main",
        newBranch: "worktree-slow",
        path: newPath,
      });
      await vi.waitFor(() => expect(finishAdd).not.toBeNull());
      finishAdd!.reject(new Error("fatal: already exists"));
      await second;
      finishAdd = running;

      await discover();
      expect(typesFor(newPath)).toEqual([]);
    });

    it("fails the create when git is stopped partway through", async () => {
      const { createStrictExitGit } = await import("../../utils/hardenedGit.js");
      vi.mocked(createStrictExitGit).mockResolvedValueOnce({
        raw: vi.fn().mockRejectedValue(new Error("git exited with null")),
      } as never);

      await service.createWorktree("req-killed", rootPath, {
        baseBranch: "main",
        newBranch: "worktree-slow",
        path: newPath,
      });

      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "req-killed", success: false })
      );
      expect(service["monitors"].has(newPath)).toBe(false);
    });

    it("installs nothing from a list read while a create started and failed", async () => {
      const list = service["listService"].list.bind(service["listService"]);
      vi.spyOn(service["listService"], "list").mockImplementationOnce(async (options) => {
        const { create } = await startCreate();
        const raw = await list(options);
        finishAdd!.reject(new Error("fatal: unable to write file"));
        await create;
        return raw;
      });

      await discover();
      expect(typesFor(newPath)).toEqual([]);
    });

    it("keeps a worktree created while the project was loading", async () => {
      const load = vi
        .spyOn(service["attachmentService"], "load")
        .mockImplementationOnce(async () => {
          const { create } = await startCreate();
          finishAdd!.resolve();
          await create;
        });

      service["initializePRService"] = vi.fn().mockResolvedValue(undefined);
      await service.loadProject("req-load", rootPath, "project-id");

      expect(load).toHaveBeenCalled();
      expect(service["monitors"].has(newPath)).toBe(true);
      expect(typesFor(newPath)).not.toContain("worktree-removed");
    });

    it("installs nothing from a list that a failed create outran", async () => {
      const { create } = await startCreate();
      const map = service["listService"].mapToWorktrees.bind(service["listService"]);
      vi.spyOn(service["listService"], "mapToWorktrees").mockImplementationOnce(async (raw) => {
        finishAdd!.reject(new Error("fatal: unable to write file"));
        await create;
        return map(raw);
      });

      await discover();

      expect(service["monitors"].has(newPath)).toBe(false);
      expect(mockSendEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "create-worktree-result",
          success: false,
        })
      );
    });

    it("keeps a worktree whose create finished after the list was taken", async () => {
      const { create } = await startCreate();
      listed = [];
      const map = service["listService"].mapToWorktrees.bind(service["listService"]);
      vi.spyOn(service["listService"], "mapToWorktrees").mockImplementationOnce(async (raw) => {
        finishAdd!.resolve();
        await create;
        return map(raw);
      });

      const attachments = vi.spyOn(service["attachmentService"], "reconcile");
      await discover();

      expect(attachments.mock.lastCall![0].has(newPath)).toBe(true);
      expect(service["monitors"].has(newPath)).toBe(true);
      expect(typesFor(newPath)).not.toContain("worktree-removed");
    });

    it("keeps a worktree whose whole create fits inside one list read", async () => {
      const map = service["listService"].mapToWorktrees.bind(service["listService"]);
      vi.spyOn(service["listService"], "mapToWorktrees").mockImplementationOnce(async (raw) => {
        const { create } = await startCreate();
        finishAdd!.resolve();
        await create;
        return map(raw);
      });

      await discover();

      expect(service["monitors"].has(newPath)).toBe(true);
      expect(typesFor(newPath)).not.toContain("worktree-removed");
    });

    it("shows a worktree git left behind when the create failed", async () => {
      const { create } = await startCreate();
      let pass: Promise<void> | undefined;
      reconcile.mockImplementation(() => {
        pass = discover();
      });
      finishAdd!.reject(new Error("post-checkout hook failed"));
      await create;

      expect(reconcile).toHaveBeenCalledOnce();
      await pass;
      expect(service["monitors"].has(newPath)).toBe(true);
    });
  });

  it("emits a worktree-update before create-worktree-result so the renderer's store picks up the new worktree", async () => {
    // Regression guard for the bug where startWithoutGitStatus never emitted
    // an initial snapshot, leaving freshly-created worktrees invisible in the
    // UI until the first watcher fire or manual refresh.
    const requestId = "test-request-store";
    const options = {
      baseBranch: "main",
      newBranch: "feature/store-sync",
      path: "/test/worktree-store",
    };

    await service.createWorktree(requestId, "/test/root", options);

    const eventTypes = mockSendEvent.mock.calls.map(
      ([event]: [{ type: string; worktreeId?: string }]) => event?.type
    );
    const firstUpdateIndex = eventTypes.indexOf("worktree-update");
    const createResultIndex = eventTypes.indexOf("create-worktree-result");

    expect(firstUpdateIndex).toBeGreaterThanOrEqual(0);
    expect(createResultIndex).toBeGreaterThanOrEqual(0);
    expect(firstUpdateIndex).toBeLessThan(createResultIndex);

    // The emitted update must carry the correct worktree id.
    const updateCall = mockSendEvent.mock.calls[firstUpdateIndex][0];
    expect(updateCall.worktree).toEqual(
      expect.objectContaining({
        id: path.resolve("/test/worktree-store"),
        branch: "feature/store-sync",
      })
    );
  });
});

describe("WorkspaceService.loadProject performance behavior", () => {
  let service: WorkspaceService;
  let mockSendEvent: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockSimpleGit.raw.mockResolvedValue(undefined);
    mockSimpleGit.checkIsRepo.mockResolvedValue(true);
    mockSendEvent = vi.fn();
    const WorkspaceServiceModule = await import("../WorkspaceService.js");
    service = new WorkspaceServiceModule.WorkspaceService(
      mockSendEvent as unknown as (
        event: import("../../../shared/types/workspace-host.js").WorkspaceHostEvent
      ) => void
    );
  });

  it("returns load-project success without waiting for PR init and full refresh", async () => {
    const rawWorktrees = [
      {
        path: "/test/worktree",
        branch: "main",
        head: "abc123",
        isDetached: false,
        isMainWorktree: true,
        bare: false,
      },
    ];

    let resolvePr!: () => void;
    let resolveRefresh!: () => void;
    const prPromise = new Promise<void>((resolve) => {
      resolvePr = resolve;
    });
    const refreshPromise = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });

    service["listService"].list = vi.fn().mockResolvedValue(rawWorktrees);
    service["syncMonitors"] = vi.fn().mockResolvedValue(undefined);
    service["initializePRService"] = vi.fn().mockReturnValue(prPromise);
    service["refreshAll"] = vi.fn().mockReturnValue(refreshPromise);

    await service.loadProject("req-1", "/test/root", "ws-test-project-id");

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "load-project-result",
        requestId: "req-1",
        success: true,
      })
    );
    expect(service["initializePRService"]).toHaveBeenCalledTimes(1);
    expect(service["refreshAll"]).toHaveBeenCalledTimes(1);

    resolvePr();
    resolveRefresh();
    await Promise.resolve();
  });

  it("uses cached worktree list between repeated reads for the same project root", async () => {
    const porcelainOutput = [
      "worktree /repo/main",
      "HEAD 0123456789abcdef",
      "branch refs/heads/main",
      "",
    ].join("\n");

    mockSimpleGit.raw.mockResolvedValue(porcelainOutput);
    service["listService"].setGit(
      mockSimpleGit as unknown as import("simple-git").SimpleGit,
      "/repo"
    );

    const first = await service["listService"].list();
    const second = await service["listService"].list();

    expect(first).toEqual(second);
    expect(mockSimpleGit.raw).toHaveBeenCalledTimes(1);
  });

  it("bypasses cache when forceRefresh is requested", async () => {
    const porcelainOutput = [
      "worktree /repo/main",
      "HEAD 0123456789abcdef",
      "branch refs/heads/main",
      "",
    ].join("\n");

    mockSimpleGit.raw.mockResolvedValue(porcelainOutput);
    service["listService"].setGit(
      mockSimpleGit as unknown as import("simple-git").SimpleGit,
      "/repo"
    );

    await service["listService"].list();
    await service["listService"].list({ forceRefresh: true });

    expect(mockSimpleGit.raw).toHaveBeenCalledTimes(2);
  });

  it("uses the worktree folder name for detached worktrees", async () => {
    const mapped = await service["listService"].mapToWorktrees([
      {
        path: "/repo/daintree-bisect/cross-worktree-diff-2026-03-06",
        branch: "",
        head: "a4b85920ee91c51a265eb7ceb98a23381d4ba08f",
        isDetached: true,
        isMainWorktree: false,
        bare: false,
      },
    ]);

    expect(mapped).toEqual([
      expect.objectContaining({
        name: "cross-worktree-diff-2026-03-06",
        head: "a4b85920ee91c51a265eb7ceb98a23381d4ba08f",
        isDetached: true,
      }),
    ]);
  });
});

describe("WorkspaceService.createWorktree submodule init", () => {
  let service: WorkspaceService;
  let mockSendEvent: any;

  const GITLINK_OID = "ed89474bb0f5f812f126c359f46fa6cad2dfe365";
  const BLOB_OID = "0123456789abcdef0123456789abcdef01234567";

  /** `git ls-files --stage -z` output: NUL-TERMINATED records, tab before path. */
  function lsFiles(entries: Array<[mode: string, oid: string, path: string]>): string {
    return entries.map(([mode, oid, p]) => `${mode} ${oid} 0\t${p}\0`).join("");
  }

  function submoduleUpdateCalls(): string[][] {
    return mockSimpleGit.raw.mock.calls
      .map((call) => call[0] as string[])
      .filter((args) => Array.isArray(args) && args[0] === "submodule");
  }

  /**
   * The tail chains several awaits before the submodule call, so one
   * `setImmediate` is not enough to drain it.
   */
  async function drainTail(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockSimpleGit.raw.mockResolvedValue(undefined);
    mockSimpleGit.checkIsRepo.mockResolvedValue(true);
    mockSimpleGit.branch.mockResolvedValue({ current: "main" });
    mockSimpleGit.branchLocal.mockResolvedValue({
      all: [],
      current: "",
      branches: {},
      detached: false,
    });

    const fsPromisesModule = await import("fs/promises");
    vi.mocked(fsPromisesModule.realpath).mockImplementation((p: any) => Promise.resolve(p));
    vi.mocked(fsPromisesModule.stat).mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    );

    mockSendEvent = vi.fn();
    const WorkspaceServiceModule = await import("../WorkspaceService.js");
    service = new WorkspaceServiceModule.WorkspaceService(mockSendEvent);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function create(options: Record<string, unknown> = {}): Promise<void> {
    await service.createWorktree("req-submodule", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/submodule",
      path: "/test/worktree",
      ...options,
    } as any);
    await drainTail();
  }

  it("does not run submodule update when the index records no gitlinks", async () => {
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "ls-files" ? lsFiles([["100644", BLOB_OID, "README.md"]]) : undefined
    );

    await create();

    expect(submoduleUpdateCalls()).toEqual([]);
  });

  it("initializes every indexed gitlink under the `all` policy", async () => {
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "ls-files"
        ? lsFiles([
            ["160000", GITLINK_OID, "vendor/lib"],
            ["100644", BLOB_OID, "README.md"],
            ["160000", GITLINK_OID, "vendor/other"],
          ])
        : undefined
    );

    await create({ submoduleInit: "all" });

    expect(submoduleUpdateCalls()).toEqual([
      [
        "submodule",
        "update",
        "--init",
        // Forces clone progress onto a non-tty stderr, which is what keeps
        // simple-git's 30s block timeout from killing a live large clone.
        "--progress",
        "--recommend-shallow",
        "--jobs",
        "4",
        "--",
        "vendor/lib",
        "vendor/other",
      ],
    ]);
  });

  it("initializes only the source checkout's populated modules under `inherit`", async () => {
    const fsPromisesModule = await import("fs/promises");
    // `vendor/lib` is checked out in the source; `vendor/huge` was deliberately
    // left out and must not be silently acquired by the new worktree.
    vi.mocked(fsPromisesModule.stat).mockImplementation(async (target: any) => {
      if (String(target).replace(/\\/g, "/").endsWith("/test/root/vendor/lib/.git")) {
        return { isDirectory: () => true, isFile: () => false } as any;
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "ls-files"
        ? lsFiles([
            ["160000", GITLINK_OID, "vendor/lib"],
            ["160000", GITLINK_OID, "vendor/huge"],
          ])
        : undefined
    );

    await create();

    const calls = submoduleUpdateCalls();
    expect(calls.length).toBe(1);
    expect(calls[0].slice(calls[0].indexOf("--") + 1)).toEqual(["vendor/lib"]);
  });

  it("skips the roster read entirely under the `none` policy", async () => {
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "ls-files" ? lsFiles([["160000", GITLINK_OID, "vendor/lib"]]) : undefined
    );

    await create({ submoduleInit: "none" });

    expect(submoduleUpdateCalls()).toEqual([]);
    const lsFilesCalls = mockSimpleGit.raw.mock.calls.filter(
      (call) => (call[0] as string[])[0] === "ls-files"
    );
    expect(lsFilesCalls.length).toBe(0);
  });

  it("reports an init failure as lifecycle-setup-error without failing the create", async () => {
    mockSimpleGit.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === "ls-files") return lsFiles([["160000", GITLINK_OID, "vendor/lib"]]);
      if (args[0] === "submodule") throw new Error("fatal: could not read from remote repository");
      return undefined;
    });

    await create({ submoduleInit: "all" });

    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "create-worktree-result",
        requestId: "req-submodule",
        success: true,
      })
    );
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "lifecycle-setup-error",
        worktreeId: path.resolve("/test/worktree"),
        message: expect.stringContaining("Submodule initialization failed"),
      })
    );
  });

  it('surfaces a malformed roster instead of reading it as "no submodules"', async () => {
    // `-z` output that does not end in NUL is a truncated stream. Treating it as
    // an empty roster is the silent-unpopulated-worktree bug this pass exists to
    // fix, so it has to fail visibly instead.
    mockSimpleGit.raw.mockImplementation(async (args: string[]) =>
      args[0] === "ls-files" ? "160000 0000 0\tvendor/lib" : undefined
    );

    await create({ submoduleInit: "all" });

    expect(submoduleUpdateCalls()).toEqual([]);
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "lifecycle-setup-error",
        message: expect.stringContaining("Submodule initialization failed"),
      })
    );
  });

  it("still runs lifecycle setup after an init failure", async () => {
    mockSimpleGit.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === "ls-files") return lsFiles([["160000", GITLINK_OID, "vendor/lib"]]);
      if (args[0] === "submodule") throw new Error("fatal: could not read from remote repository");
      return undefined;
    });
    const setupSpy = vi
      .spyOn(service["setupCoordinator"], "runLifecycleSetup")
      .mockResolvedValue({ ok: true });

    await create({ submoduleInit: "all" });

    // The failing init has to have actually run, or this asserts nothing about
    // ordering — it would pass with the whole submodule pass deleted.
    expect(submoduleUpdateCalls().length).toBe(1);
    // One unreachable private submodule must not leave the worktree completely
    // unprovisioned — there is no retry path for setup.
    expect(setupSpy).toHaveBeenCalledTimes(1);
  });

  it('surfaces an unreadable roster instead of reading it as "no submodules"', async () => {
    // `git.raw` resolving to something that is not a string is an unknown, and an
    // unknown answered as "no submodules" is the silent-empty-worktree bug.
    mockSimpleGit.raw.mockResolvedValue(undefined);

    await create({ submoduleInit: "all" });

    expect(submoduleUpdateCalls()).toEqual([]);
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "lifecycle-setup-error",
        message: expect.stringContaining("no readable output"),
      })
    );
  });

  it("finishes submodule init before lifecycle setup is dispatched", async () => {
    const order: string[] = [];
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });

    mockSimpleGit.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === "ls-files") return lsFiles([["160000", GITLINK_OID, "vendor/lib"]]);
      if (args[0] === "submodule") {
        order.push("submodule-update:start");
        await updateGate;
        order.push("submodule-update:end");
      }
      return undefined;
    });

    const setupSpy = vi
      .spyOn(service["setupCoordinator"], "runLifecycleSetup")
      .mockImplementation(async () => {
        order.push("lifecycle-setup");
        return { ok: true };
      });

    await service.createWorktree("req-order", "/test/root", {
      baseBranch: "main",
      newBranch: "feature/order",
      path: "/test/worktree",
      submoduleInit: "all",
    } as any);
    await drainTail();

    expect(order).toEqual(["submodule-update:start"]);
    expect(setupSpy).not.toHaveBeenCalled();

    releaseUpdate();
    await drainTail();

    expect(order).toEqual(["submodule-update:start", "submodule-update:end", "lifecycle-setup"]);
  });
});
