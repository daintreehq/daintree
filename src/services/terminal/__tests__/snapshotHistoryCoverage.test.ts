import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { countLogicalLines, snapshotCoversPaneHistory } from "../snapshotHistoryCoverage";

const ROWS = 24;
const SCROLLBACK = 5000;

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

async function pane(data: string, cols = 80): Promise<Terminal> {
  const terminal = new Terminal({
    cols,
    rows: ROWS,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
  });
  await write(terminal, data);
  return terminal;
}

function lines(count: number, text = (index: number) => `line ${index}`): string {
  return Array.from({ length: count }, (_, index) => text(index)).join("\r\n");
}

function covers(terminal: Terminal, data: string, cols = 80): Promise<boolean> {
  return snapshotCoversPaneHistory(
    { buffer: terminal.buffer.normal, rows: terminal.rows, scrollback: SCROLLBACK },
    { data, cols, rows: ROWS }
  );
}

describe("snapshotCoversPaneHistory (#18452)", () => {
  it("accepts a snapshot holding the history the pane has", async () => {
    const terminal = await pane(lines(1000));

    await expect(covers(terminal, lines(1000))).resolves.toBe(true);
  });

  it("refuses a snapshot from a host that trimmed its history", async () => {
    const terminal = await pane(lines(1000));

    await expect(covers(terminal, lines(100))).resolves.toBe(false);
  });

  it("refuses a trim through long wrapped lines that leaves the line count close", async () => {
    // 300 lines, each wrapped over 4 rows: 1,200 rows of history.
    const long = (index: number) => `${index} ${"x".repeat(300)}`;
    const terminal = await pane(lines(300, long));

    // The host kept the last 30 of those lines.
    const trimmed = lines(300, long).split("\r\n").slice(-30).join("\r\n");
    await expect(covers(terminal, trimmed)).resolves.toBe(false);
    await expect(covers(terminal, lines(300, long))).resolves.toBe(true);
  });

  it("compares lines, not rows, when the host captured at another width", async () => {
    const long = (index: number) => `${index} ${"x".repeat(150)}`;
    const terminal = await pane(lines(400, long), 80);

    // At 200 columns none of these wrap: 400 rows against the pane's 800.
    await expect(covers(terminal, lines(400, long), 200)).resolves.toBe(true);
  });

  it("doesn't count the alternate screen as history", async () => {
    const terminal = await pane(lines(500));

    // 460 lines of history, then a full alternate screen on top.
    const snapshot = `${lines(460)}\x1b[?1049h\x1b[H${lines(ROWS, () => "frame")}`;
    await expect(covers(terminal, snapshot)).resolves.toBe(false);
  });

  it("allows the rows a garbled pane gained from output the host never saw", async () => {
    const terminal = await pane(lines(500));
    await write(terminal, "\r\ngarbage\r\ngarbage\r\ngarbage");

    await expect(covers(terminal, lines(500))).resolves.toBe(true);
  });

  it("accepts any snapshot for a pane with no history to lose", async () => {
    const terminal = await pane(lines(30));

    await expect(covers(terminal, "")).resolves.toBe(true);
  });

  it("counts wrapped rows as part of the line they continue", async () => {
    const terminal = await pane(lines(3, () => "y".repeat(200)));

    // Each 200-character line takes three 80-column rows.
    expect(terminal.buffer.normal.length).toBeGreaterThanOrEqual(9);
    expect(countLogicalLines(terminal.buffer.normal)).toBe(terminal.buffer.normal.length - 6);
  });
});
