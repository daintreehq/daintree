// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { screenReplayStaysOnScreen } from "../screenReplayProbe";

const pane = (activeVersion = "6") => ({ cols: 80, rows: 24, unicode: { activeVersion } });

/** The host's screen read after `data`, as the pty host serializes it. */
async function hostScreen(data: string): Promise<string> {
  const mirror = new Terminal({ cols: 80, rows: 24, scrollback: 100, allowProposedApi: true });
  const addon = new SerializeAddon();
  mirror.loadAddon(addon);
  await new Promise<void>((resolve) => mirror.write(data, resolve));
  const screen = addon.serialize({ scrollback: 0 });
  mirror.dispose();
  return screen;
}

describe("screenReplayStaysOnScreen (#18452)", () => {
  it("passes an ordinary full screen, wrapped rows included", async () => {
    const rows = Array.from(
      { length: 30 },
      (_, i) => `row ${i} ` + "x".repeat(i % 3 === 0 ? 100 : 10)
    );
    expect(await screenReplayStaysOnScreen(await hostScreen(rows.join("\r\n")), pane())).toBe(true);
  });

  it("catches a row the serializer lays out wider than the grid", async () => {
    // With autowrap off, `e` overwrites the wide character's trailing cell,
    // and the serialized row carries both again.
    let data = "\x1b[?7l";
    for (let row = 1; row <= 24; row++) data += `\x1b[${row};79H界e`;
    expect(await screenReplayStaysOnScreen(await hostScreen(data), pane())).toBe(false);
  });

  it("catches a single row that would scroll", async () => {
    const data = "\x1b[?7l\x1b[24;79H界e";
    expect(await screenReplayStaysOnScreen(await hostScreen(data), pane())).toBe(false);
  });

  it("catches an alternate frame that would scroll on a pane refusing the switch", async () => {
    // Overflows only the alternate screen, which has no history of its own,
    // until the switch is refused and it lands on the main screen.
    const data = await hostScreen("shell one\r\n\x1b[?1049h\x1b[?7l\x1b[24;79H界e");
    expect(data).toContain("\x1b[?1049h");
    expect(await screenReplayStaysOnScreen(data, pane())).toBe(false);
  });

  it("passes an alternate frame that fits either way", async () => {
    const data = await hostScreen("shell\r\n\x1b[?1049h\x1b[H\x1b[2Jframe");
    expect(await screenReplayStaysOnScreen(data, pane())).toBe(true);
  });

  it("measures rows with the pane's width table", async () => {
    // 45 emoji fit 80 columns at Unicode 6 widths and wrap at Unicode 11's.
    const screen = Array.from({ length: 24 }, () => "😀".repeat(45)).join("\r\n");
    expect(await screenReplayStaysOnScreen(screen, pane("6"))).toBe(true);
    expect(await screenReplayStaysOnScreen(screen, pane("11"))).toBe(false);
  });
});
