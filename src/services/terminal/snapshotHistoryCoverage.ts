import type { IBuffer } from "@xterm/xterm";
import type { SerializedTerminalSnapshot } from "@shared/types/terminal";

type HeadlessModule = typeof import("@xterm/headless");

/** Rows that start a line, rather than continue the one above when it wrapped. */
export function countLogicalLines(buffer: Pick<IBuffer, "length" | "getLine">): number {
  let lines = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    if (line && !line.isWrapped) lines += 1;
  }
  return lines;
}

/**
 * Whether a host snapshot holds at least the history a pane already has, so
 * replacing the pane's buffer with it loses nothing (#18452). The host can
 * trim its mirror of a pane that is on screen (an idle terminal on entering
 * Efficiency mode), which the pane's own history never is.
 *
 * The snapshot is parsed in a throwaway headless xterm, so both sides are
 * counted the way xterm lays them out: logical lines, since the snapshot was
 * captured at its own width, and the normal buffer only, since the alternate
 * screen holds no history. A screen's worth of slack covers the rows a
 * garbled pane gained from output the host never saw.
 *
 * Loaded on demand: only a person's Redraw parses a snapshot this way.
 */
export async function snapshotCoversPaneHistory(
  pane: { buffer: Pick<IBuffer, "length" | "getLine">; rows: number; scrollback: number },
  snapshot: Pick<SerializedTerminalSnapshot, "data" | "cols" | "rows">
): Promise<boolean> {
  const paneLines = countLogicalLines(pane.buffer);
  // A pane with no more than a screen's worth of slack beyond one screen has
  // no history a snapshot could fall short of.
  if (paneLines <= pane.rows * 2) return true;

  const module = (await import("@xterm/headless")) as HeadlessModule & {
    default?: Partial<HeadlessModule>;
  };
  // xterm ships a webpack-CJS build, so its named exports can sit on `default`.
  const Terminal = module.Terminal ?? module.default?.Terminal;
  if (!Terminal) return false;
  const probe = new Terminal({
    cols: snapshot.cols,
    rows: snapshot.rows,
    // The pane can't hold more than its own capacity, so neither need the probe.
    scrollback: Math.max(pane.scrollback, paneLines),
    allowProposedApi: true,
  });
  try {
    await new Promise<void>((resolve) => probe.write(snapshot.data, resolve));
    return countLogicalLines(probe.buffer.normal) + pane.rows >= paneLines;
  } finally {
    probe.dispose();
  }
}
