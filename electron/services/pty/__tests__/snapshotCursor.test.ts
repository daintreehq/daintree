import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import {
  withCursorAfterScrollRegion,
  withoutCursorAfterScrollRegion,
} from "../analysis/snapshotCursor.js";

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

function screen(terminal: Terminal): string[] {
  const buffer = terminal.buffer.active;
  return Array.from(
    { length: terminal.rows },
    (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? ""
  );
}

describe("the cursor in mirror snapshots (#18369)", () => {
  const terminals: Terminal[] = [];

  afterEach(() => {
    for (const terminal of terminals.splice(0)) terminal.dispose();
  });

  function make(): Terminal {
    const terminal = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
    terminals.push(terminal);
    return terminal;
  }

  async function mirrorAfter(output: string): Promise<[Terminal, string]> {
    const mirror = make();
    const addon = new SerializeAddon();
    mirror.loadAddon(addon);
    await write(mirror, output);
    return [mirror, addon.serialize()];
  }

  async function repaint(data: string): Promise<Terminal> {
    const view = make();
    await write(view, data);
    return view;
  }

  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");

  it("puts the cursor back where the program left it inside its scroll region", async () => {
    const [mirror, serialized] = await mirrorAfter(`${lines}\x1b[3;10r\x1b[6;8Hmid`);
    expect(serialized.endsWith("\x1b[3;10r")).toBe(true);

    // The serializer's own output leaves a repainted view's cursor at home.
    const unpatched = await repaint(serialized);
    expect([unpatched.buffer.active.cursorY, unpatched.buffer.active.cursorX]).toEqual([0, 0]);

    const view = await repaint(withCursorAfterScrollRegion(serialized, mirror));
    expect([view.buffer.active.cursorY, view.buffer.active.cursorX]).toEqual([5, 10]);

    // The program's next relative write lands on the same row in both.
    const next = "\r\x1b[2Kredrawn\x1b[1Bbelow";
    await write(mirror, next);
    await write(view, next);
    expect(screen(view)).toEqual(screen(mirror));
  });

  it("counts from the region's top under origin mode", async () => {
    const [mirror, serialized] = await mirrorAfter(`${lines}\x1b[4;11r\x1b[?6h\x1b[3;5Hin`);
    expect(serialized.endsWith("\x1b[4;11r")).toBe(true);

    const view = await repaint(withCursorAfterScrollRegion(serialized, mirror));
    expect([view.buffer.active.cursorY, view.buffer.active.cursorX]).toEqual([
      mirror.buffer.active.cursorY,
      mirror.buffer.active.cursorX,
    ]);
    expect(mirror.buffer.active.cursorY).toBe(5);
  });

  it("follows the alternate screen's cursor", async () => {
    const [mirror, serialized] = await mirrorAfter(
      `${lines}\x1b[?1049h\x1b[2;9r\x1b[7;3Hpanel\x1b[4;20Hx`
    );
    const view = await repaint(withCursorAfterScrollRegion(serialized, mirror));
    expect(view.buffer.active.type).toBe("alternate");
    expect([view.buffer.active.cursorY, view.buffer.active.cursorX]).toEqual([3, 20]);
  });

  it("leaves a snapshot with the default region as it was", async () => {
    const [mirror, serialized] = await mirrorAfter(`${lines}\x1b[5;9H`);
    expect(withCursorAfterScrollRegion(serialized, mirror)).toBe(serialized);
  });

  it("takes the cursor back off for a replay into a new session", async () => {
    const [mirror, serialized] = await mirrorAfter(`${lines}\x1b[3;10r\x1b[6;8Hmid`);
    const live = withCursorAfterScrollRegion(serialized, mirror);
    expect(live).not.toBe(serialized);
    expect(withoutCursorAfterScrollRegion(live)).toBe(serialized);
    // Only a cursor right after a scroll region is the one put back.
    expect(withoutCursorAfterScrollRegion("screen\x1b[6;8H")).toBe("screen\x1b[6;8H");
  });
});
