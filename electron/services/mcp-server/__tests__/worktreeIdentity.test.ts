import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeWorktreeCreationStamp } from "../../../utils/worktreeCreationStamp.js";
import { readWorktreeIdentity, readWorktreeIdentityWithin } from "../worktreeIdentity.js";

// #18318: which worktree sits at a path, as a later run can tell it apart.
describe("readWorktreeIdentity", () => {
  let root: string;
  let checkout: string;
  let adminDir: string;

  /** A linked worktree as git lays it out, stamped as Daintree stamps its own. */
  async function makeWorktree(createdAt: number, name = "feature") {
    adminDir = path.join(root, "repo", ".git", "worktrees", name);
    await mkdir(adminDir, { recursive: true });
    await mkdir(checkout, { recursive: true });
    await writeFile(path.join(checkout, ".git"), `gitdir: ${adminDir}\n`);
    await writeWorktreeCreationStamp(adminDir, { createdAt, branch: "feature" });
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "wt-identity-")));
    checkout = path.join(root, "worktrees", "feature");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads the same identity for the same worktree, and another once it is made again", async () => {
    await makeWorktree(1_000);
    const first = await readWorktreeIdentity(checkout);
    expect(first).toEqual(JSON.stringify([adminDir, 1_000, "feature"]));
    expect(await readWorktreeIdentity(checkout)).toBe(first);

    await rm(checkout, { recursive: true });
    await rm(adminDir, { recursive: true });
    await makeWorktree(2_000);
    const second = await readWorktreeIdentity(checkout);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it("follows a relative pointer from the checkout's physical location", async () => {
    await makeWorktree(1_000);
    await writeFile(path.join(checkout, ".git"), `gitdir: ${path.relative(checkout, adminDir)}\n`);
    const linked = path.join(root, "linked");
    await symlink(checkout, linked);

    expect(await readWorktreeIdentity(linked)).toEqual(
      JSON.stringify([adminDir, 1_000, "feature"])
    );
  });

  it("is null for a path with nothing there, a main checkout, or no stamp", async () => {
    expect(await readWorktreeIdentity(checkout)).toBeNull();
    expect(await readWorktreeIdentity("relative/path")).toBeNull();

    await mkdir(path.join(checkout, ".git"), { recursive: true });
    expect(await readWorktreeIdentity(checkout)).toBeNull();

    await rm(path.join(checkout, ".git"), { recursive: true });
    const unstamped = path.join(root, "repo", ".git", "worktrees", "hand-made");
    await mkdir(unstamped, { recursive: true });
    await writeFile(path.join(checkout, ".git"), `gitdir: ${unstamped}\n`);
    expect(await readWorktreeIdentity(checkout)).toBeNull();
  });

  it("rejects a stamp it can't read rather than calling it either answer", async () => {
    await makeWorktree(1_000);
    await writeFile(path.join(adminDir, "daintree-created"), "{not json");
    await expect(readWorktreeIdentity(checkout)).rejects.toThrow();
  });

  it("rejects a read that outlasts its deadline", async () => {
    await expect(
      readWorktreeIdentityWithin("/any", () => new Promise(() => {}), 5)
    ).rejects.toThrow(/timed out/);
  });
});
