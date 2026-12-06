import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { trackMouseEncoding, withMouseEncoding } from "../analysis/mouseEncoding.js";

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

  it("restores SGR or SGR-pixel reporting, which outlives a tracking toggle", async () => {
    const terminal = mirror();
    expect(withMouseEncoding("screen", terminal)).toBe("screen");

    await write(terminal, "\x1b[?1000h\x1b[?1016h\x1b[?1000l");
    expect(withMouseEncoding("screen", terminal)).toBe("screen\x1b[?1016h");

    await write(terminal, SGR);
    expect(withMouseEncoding("screen", terminal)).toBe(`screen${SGR}`);
  });

  it("drops the encoding when the program resets either one or the terminal", async () => {
    const terminal = mirror();
    await write(terminal, "\x1b[?1002;1006h\x1b[?1006l");
    expect(withMouseEncoding("screen", terminal)).toBe("screen");

    await write(terminal, "\x1b[?1016h\x1b[?1016l");
    expect(withMouseEncoding("screen", terminal)).toBe("screen");

    await write(terminal, `${SGR}\x1bc\x1b[?1000h`);
    expect(withMouseEncoding("screen", terminal)).toBe("screen");
  });

  it("goes ahead of the scroll region a snapshot ends on, where the input modes are read", async () => {
    const terminal = mirror();
    await write(terminal, SGR);
    expect(withMouseEncoding("screen\x1b[?2004h\x1b[2;20r", terminal)).toBe(
      `screen\x1b[?2004h${SGR}\x1b[2;20r`
    );
  });

  it("keeps SGR reporting through a repaint, which the serializer alone loses", async () => {
    const source = mirror();
    const addon = new SerializeAddon();
    source.loadAddon(addon);
    await write(source, `\x1b[?1000h${SGR}hello`);

    const plain = mirror();
    await write(plain, addon.serialize());
    expect(plain.modes.mouseTrackingMode).toBe("vt200");
    expect(withMouseEncoding("", plain)).toBe("");

    const repainted = mirror();
    await write(repainted, withMouseEncoding(addon.serialize(), source));
    expect(withMouseEncoding("", repainted)).toBe(SGR);
  });
});
