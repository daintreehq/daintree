import type { Terminal as HeadlessTerminalType } from "@xterm/headless";

// eslint-disable-next-line no-control-regex -- the escape SerializeAddon writes
const TRAILING_SCROLL_REGION = /\x1b\[(\d+);\d+r$/;

/**
 * A snapshot of the mirror with its cursor back where the program left it.
 * SerializeAddon places the cursor and then writes a non-default scroll region
 * last, and setting a region homes the cursor, so a view repainted from the
 * snapshot would take the program's next relative write at the wrong row. The
 * cursor goes back by absolute position, which origin mode counts from the
 * region's top.
 */
export function withCursorAfterScrollRegion(data: string, terminal: HeadlessTerminalType): string {
  const region = TRAILING_SCROLL_REGION.exec(data);
  if (!region) return data;
  const buffer = terminal.buffer.active;
  const top = terminal.modes.originMode ? Number(region[1]) - 1 : 0;
  const row = Math.max(0, buffer.cursorY - top) + 1;
  const col = Math.min(buffer.cursorX, terminal.cols - 1) + 1;
  return `${data}\x1b[${row};${col}H`;
}
