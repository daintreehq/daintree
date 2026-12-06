import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { installTitleTap, type TitleTap } from "../analysis/titleTap.js";

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

describe("installTitleTap (#18369)", () => {
  let terminal: Terminal | undefined;
  let tap: TitleTap | undefined;

  afterEach(() => {
    tap?.dispose();
    terminal?.dispose();
    tap = undefined;
    terminal = undefined;
  });

  function setup(): string[] {
    terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const titles: string[] = [];
    tap = installTitleTap(terminal, (title) => titles.push(title));
    return titles;
  }

  it("reports OSC 0 and 2 titles with either terminator, split across writes or not", async () => {
    const titles = setup();
    await write(terminal!, "\x1b]0;one\x07");
    await write(terminal!, "\x1b]2;tw");
    await write(terminal!, "o\x1b\\");
    expect(titles).toEqual(["one", "two"]);
  });

  it("reports the title a title-stack restore brings back", async () => {
    const titles = setup();
    await write(terminal!, "\x1b]2;saved\x07\x1b[22;0t\x1b]2;temporary\x07\x1b[23;0t");
    expect(titles).toEqual(["saved", "temporary", "saved"]);
  });

  it("reports nothing a replay of saved output sets, and everything after it", async () => {
    const titles = setup();
    tap!.withholdDuring(() => {
      terminal!.write("\x1b]2;from the last run\x07");
    });
    await write(terminal!, "\x1b]2;live\x07");
    expect(titles).toEqual(["live"]);
  });

  it("stops reporting once disposed", async () => {
    const titles = setup();
    tap!.dispose();
    await write(terminal!, "\x1b]2;late\x07");
    expect(titles).toEqual([]);
  });
});
