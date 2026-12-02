import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { readWorktreeCreationStamp } from "../../utils/worktreeCreationStamp.js";

/** How long reading a worktree's identity may take: a stale network mount must not hold a call. */
export const WORKTREE_IDENTITY_DEADLINE_MS = 2_000;

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Which worktree sits at `worktreeId` now, as a restart can tell it apart
 * (#18318): its own git directory and the creation stamp Daintree wrote there
 * when it made it (#17321). Git gives a worktree made again at the path a new
 * administrative directory, so a new stamp or none, while the id, a path, stays
 * the same.
 *
 * Null when the path holds no linked worktree Daintree stamped: nothing there,
 * a main checkout, or no stamp. Rejects when that can't be told, so a caller
 * never reads "unknown" as either answer.
 */
export async function readWorktreeIdentity(worktreeId: string): Promise<string | null> {
  if (!path.isAbsolute(worktreeId)) return null;
  let pointer: string;
  try {
    pointer = await readFile(path.join(worktreeId, ".git"), "utf8");
  } catch (error) {
    // A directory is a main checkout's `.git`, which no Assistant created.
    if (isMissing(error) || (error as NodeJS.ErrnoException).code === "EISDIR") return null;
    throw error;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match) return null;
  let gitDir: string;
  try {
    // A relative pointer resolves from the checkout's physical location, as git resolves it.
    gitDir = await realpath(path.resolve(await realpath(worktreeId), match[1]!));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const stamp = await readWorktreeCreationStamp(gitDir);
  if (stamp === null) return null;
  return JSON.stringify([gitDir, stamp.createdAt, stamp.branch]);
}

/** {@link readWorktreeIdentity} within its deadline, rejecting past it. */
export async function readWorktreeIdentityWithin(
  worktreeId: string,
  read: (worktreeId: string) => Promise<string | null> = readWorktreeIdentity,
  deadlineMs: number = WORKTREE_IDENTITY_DEADLINE_MS
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Reading the worktree's identity timed out.")),
      deadlineMs
    );
  });
  try {
    return await Promise.race([read(worktreeId), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
