import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceService } from "../WorkspaceService.js";
import type { WorkspaceHostEvent } from "../../../shared/types/workspace-host.js";

vi.mock("../../utils/parcelWatcherBackend.js", () => ({
  subscribeParcelWatcher: vi.fn(() => Promise.resolve({ unsubscribe: vi.fn() })),
}));

// Inherited selectors would point the fixture's git at some other repository.
const {
  GIT_DIR: _gitDir,
  GIT_WORK_TREE: _gitWorkTree,
  GIT_INDEX_FILE: _gitIndexFile,
  ...inheritedEnv
} = process.env;
const GIT_ENV = {
  ...inheritedEnv,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, env: GIT_ENV, stdio: "ignore" });
}

type AllStates = Extract<WorkspaceHostEvent, { type: "all-states" }>;

/**
 * The host-side half of #14178: what a workspace host enumerates for a folder
 * that gains a repository after it loaded. The pool half — replacing that host
 * once init completes — is covered by `WorkspaceClient.gitInit.test.ts`.
 */
describe("WorkspaceService enumeration across git init (#14178)", () => {
  let root: string;
  const services: WorkspaceService[] = [];

  async function loadedService(
    folder = root,
    openedWithoutGit = false
  ): Promise<{
    service: WorkspaceService;
    states: () => AllStates;
    detected: () => boolean[];
  }> {
    const events: WorkspaceHostEvent[] = [];
    const { WorkspaceService } = await import("../WorkspaceService.js");
    const service = new WorkspaceService((event) => {
      events.push(event);
    });
    services.push(service);
    await service.loadProject("load", folder, "project-id", {}, {}, undefined, openedWithoutGit);
    const loaded = events.find((e) => e.type === "load-project-result");
    expect(loaded).toMatchObject({ success: true });
    return {
      service,
      states: () => {
        service.getAllStates("states");
        return events.filter((e): e is AllStates => e.type === "all-states").at(-1)!;
      },
      detected: () => events.flatMap((e) => (e.type === "repository-detected" ? [e.loaded] : [])),
    };
  }

  beforeEach(() => {
    root = realpathSync.native(
      mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "git-init-enum-"))
    );
    writeFileSync(path.join(root, "README.md"), "hello\n");
  });

  afterEach(async () => {
    for (const service of services.splice(0)) service.dispose();
    // Disposed monitors can still have exiting git processes holding the cwd on Windows.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("keeps a pre-init host's empty verdict, and a fresh host enumerates the main worktree", async () => {
    const before = await loadedService();
    expect(before.states()).toMatchObject({ states: [], gitBacked: false });

    git(root, "init", "-q", "-b", "main");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "Initial commit");

    // The host that loaded first never re-probes: this is why it must be replaced.
    expect(before.states()).toMatchObject({ states: [], gitBacked: false });

    const after = await loadedService();
    const { states, gitBacked } = after.states();
    expect(gitBacked).toBe(true);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ path: root, isMainWorktree: true, branch: "main" });
  });

  it("enumerates the main worktree of a repository initialized without a commit", async () => {
    // A guided init with the commit unticked, or skipped for a missing identity.
    git(root, "init", "-q", "-b", "main");

    const { states, gitBacked } = (await loadedService()).states();
    expect(gitBacked).toBe(true);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ path: root, isMainWorktree: true });
  });

  describe("a folder opened without git (#18591)", () => {
    // Its first probe and first retry, each one git process.
    const detectorSettled = () => new Promise((resolve) => setTimeout(resolve, 1_000));

    it("reports a repository created outside Daintree, without a commit or a write", async () => {
      const { states, detected } = await loadedService(root, true);
      expect(states()).toMatchObject({ states: [], gitBacked: false });

      git(root, "init", "-q", "-b", "main");

      await vi.waitFor(() => expect(detected()).toEqual([false]), {
        timeout: 10_000,
      });
      // Still no monitor here: main replaces this host (#11405).
      expect(states()).toMatchObject({ states: [], gitBacked: false });
      expect(readdirSync(root).sort()).toEqual([".git", "README.md"]);
      expect(readdirSync(path.join(root, ".git"))).not.toContain("index");
      expect(() => git(root, "rev-parse", "--verify", "HEAD")).toThrow();
    });

    it("reports one that was already there when it loaded", async () => {
      git(root, "init", "-q", "-b", "main");
      const { states, detected } = await loadedService(root, true);
      expect(detected()).toEqual([true]);
      expect(states().states).toHaveLength(1);
    });

    it("ignores a repository in a parent directory, even behind a broken .git", async () => {
      const child = path.join(root, "child");
      mkdirSync(child);
      git(root, "init", "-q", "-b", "main");

      const inside = await loadedService(child, true);
      expect(inside.states()).toMatchObject({ states: [], gitBacked: false });

      mkdirSync(path.join(child, ".git"));
      const broken = await loadedService(child, true);
      expect(broken.states()).toMatchObject({ states: [], gitBacked: false });
      await detectorSettled();
      expect([...inside.detected(), ...broken.detected()]).toEqual([]);
    });

    it("ignores a repository in a subfolder", async () => {
      mkdirSync(path.join(root, "sub"));
      git(path.join(root, "sub"), "init", "-q");
      const { states, detected } = await loadedService(root, true);
      expect(states()).toMatchObject({ states: [], gitBacked: false });
      await detectorSettled();
      expect(detected()).toEqual([]);
    });

    it("says nothing of a repository that was opened as one", async () => {
      git(root, "init", "-q", "-b", "main");
      expect((await loadedService()).detected()).toEqual([]);
    });
  });
});
