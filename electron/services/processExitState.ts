/**
 * Where a process is in its exit, read from one `ps` STAT field.
 *
 * - `zombie`: it has exited and only its process-table slot is left (`Z`, or
 *   Linux's `X`).
 * - `exiting`: it has begun exiting and the kernel hasn't finished. macOS marks
 *   this with the `E` flag, often beside `U` (uninterruptible wait), and no
 *   signal can end it. Linux `ps` shows no such flag: a `D` process may or may
 *   not have begun exiting, so it reads as `running`.
 * - `running`: anything else.
 */
export type ProcessExitState = "running" | "exiting" | "zombie";

export function classifyProcessStat(stat: string): ProcessExitState {
  const state = stat.charAt(0);
  if (state === "Z" || state === "X") return "zombie";
  // Only macOS uses `E`, and only as a flag after the state letter.
  if (stat.slice(1).includes("E")) return "exiting";
  return "running";
}
