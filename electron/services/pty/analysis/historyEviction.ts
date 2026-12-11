import type { Terminal as HeadlessTerminal } from "@xterm/headless";
import type { SerializedTerminalSnapshot } from "../../../../shared/types/terminal.js";

/**
 * Whether a mirror may have dropped history rows (#18452). xterm evicts the
 * oldest row only while the normal buffer is full, its scrolled-off rows at
 * the scrollback cap, and a full buffer stays full until the cap changes or
 * the buffer is cleared, so checking at each cap change and at each read sees
 * every eviction a later reader could miss. `nextCap` is a cap about to apply,
 * which evicts what lies past it.
 */
export function mayHaveEvictedHistory(terminal: HeadlessTerminal, nextCap?: number): boolean {
  const scrolledOff = terminal.buffer.normal.baseY;
  if (scrolledOff >= (terminal.options.scrollback ?? 0)) return true;
  return nextCap !== undefined && scrolledOff > nextCap;
}

/**
 * Stamp a live snapshot with how much history the mirror holds, so a view can
 * tell whether replacing its own buffer with the snapshot would lose rows it
 * still has. A mirror that never evicted holds every row since the session
 * began.
 */
export function withHistoryExtent(
  snapshot: SerializedTerminalSnapshot,
  terminal: HeadlessTerminal,
  evicted: boolean
): SerializedTerminalSnapshot {
  const historyRows = terminal.buffer.normal.baseY;
  return evicted
    ? { ...snapshot, historyRows, historyEvicted: true }
    : { ...snapshot, historyRows };
}
