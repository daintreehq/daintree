import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { mouseEncodingSuffix, trackMouseEncoding } from "../analysis/mouseEncoding.js";

const SGR = "\x1b[?1006h";

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

describe("mouse encoding in mirror snapshots", () => {
  const terminals: Terminal[] = [];

  afterEach(() => {
    for (const terminal of terminals.splice(0)) terminal.dispose();
  });

  function mirror(): Terminal {
    const terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    terminals.push(terminal);
    trackMouseEncoding(terminal);
    return terminal;
  }

  it("restores SGR or SGR-pixel reporting only while a tracking mode is on", async () => {
    const terminal = mirror();
    await write(terminal, SGR);
    expect(mouseEncodingSuffix(terminal)).toBe("");

    await write(terminal, "\x1b[?1000h");
    expect(mouseEncodingSuffix(terminal)).toBe(SGR);

    await write(terminal, "\x1b[?1016h");
    expect(mouseEncodingSuffix(terminal)).toBe("\x1b[?1016h");
  });

  it("drops the encoding when the program resets it or the terminal", async () => {
    const terminal = mirror();
    await write(terminal, "\x1b[?1002;1006h");
    expect(mouseEncodingSuffix(terminal)).toBe(SGR);

    await write(terminal, "\x1b[?1006l");
    expect(mouseEncodingSuffix(terminal)).toBe("");

    await write(terminal, "\x1b[?1006h\x1bc\x1b[?1000h");
    expect(mouseEncodingSuffix(terminal)).toBe("");
  });

  it("keeps SGR reporting through a repaint, which the serializer alone loses", async () => {
    const source = mirror();
    const addon = new SerializeAddon();
    source.loadAddon(addon);
    await write(source, "\x1b[?1000h\x1b[?1006hhello");

    const plain = mirror();
    await write(plain, addon.serialize());
    expect(plain.modes.mouseTrackingMode).toBe("vt200");
    expect(mouseEncodingSuffix(plain)).toBe("");

    const repainted = mirror();
    await write(repainted, addon.serialize() + mouseEncodingSuffix(source));
    expect(mouseEncodingSuffix(repainted)).toBe(SGR);
  });
});
