import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  serializeForPersistence,
  serializeTerminal,
  serializeTerminalAsync,
  serializeTerminalTail,
} from "../terminalSerialization.js";
import { disposeTerminalSerializerService } from "../TerminalSerializerService.js";
import type { TerminalInfo } from "../types.js";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { trackMouseEncoding } from "../analysis/mouseEncoding.js";

type AddonStub = { serialize: ReturnType<typeof vi.fn> };

function makeTerminalInfo(overrides: Partial<TerminalInfo>): TerminalInfo {
  return overrides as unknown as TerminalInfo;
}

function makeAddon(impl: () => string = () => "snapshot"): AddonStub {
  return { serialize: vi.fn(impl) };
}

describe("terminalSerialization guards", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
    disposeTerminalSerializerService();
  });

  it("serializeTerminal returns null without logging when the addon is gone", () => {
    const info = makeTerminalInfo({ serializeAddon: undefined, preservedSnapshot: undefined });
    expect(serializeTerminal("t1", info)).toBeNull();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("serializeTerminalAsync returns null without logging when the headless terminal is gone", async () => {
    const info = makeTerminalInfo({
      headlessTerminal: undefined,
      serializeAddon: undefined,
      preservedSnapshot: undefined,
    });
    await expect(serializeTerminalAsync("t1", info)).resolves.toBeNull();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("serializeTerminalAsync still logs genuine serialize failures on a live terminal", async () => {
    const addon = makeAddon(() => {
      throw new Error("serialize boom");
    });
    const info = makeTerminalInfo({
      headlessTerminal: {
        buffer: { active: { length: 10 } },
      } as unknown as TerminalInfo["headlessTerminal"],
      serializeAddon: addon as unknown as TerminalInfo["serializeAddon"],
      preservedSnapshot: undefined,
    });
    await expect(serializeTerminalAsync("t1", info)).resolves.toBeNull();
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("serializeTerminal stamps preservedSnapshotLastAccessedAt when serving a preserved snapshot", () => {
    const info = makeTerminalInfo({
      preservedSnapshot: { data: "cached", cols: 80, rows: 24 },
      preservedSnapshotLastAccessedAt: 0,
    });
    const before = Date.now();
    expect(serializeTerminal("t1", info)).toEqual({ data: "cached", cols: 80, rows: 24 });
    expect(info.preservedSnapshotLastAccessedAt).toBeGreaterThanOrEqual(before);
  });

  it("serializeTerminalAsync stamps preservedSnapshotLastAccessedAt when serving a preserved snapshot", async () => {
    const info = makeTerminalInfo({
      preservedSnapshot: { data: "cached", cols: 80, rows: 24 },
      preservedSnapshotLastAccessedAt: 0,
    });
    const before = Date.now();
    await expect(serializeTerminalAsync("t1", info)).resolves.toEqual({
      data: "cached",
      cols: 80,
      rows: 24,
    });
    expect(info.preservedSnapshotLastAccessedAt).toBeGreaterThanOrEqual(before);
  });

  it("does not stamp preservedSnapshotLastAccessedAt on the non-preserved path", () => {
    const info = makeTerminalInfo({
      // The live mirror is the only source for the capture grid on this path,
      // so serializing without one yields null rather than a geometry-less
      // payload that would replay at whatever width it lands in (#11552).
      headlessTerminal: {
        cols: 120,
        rows: 40,
        buffer: { active: { length: 10 } },
        modes: { mouseTrackingMode: "none" },
      } as unknown as TerminalInfo["headlessTerminal"],
      serializeAddon: makeAddon() as unknown as TerminalInfo["serializeAddon"],
      preservedSnapshot: undefined,
      preservedSnapshotLastAccessedAt: undefined,
    });
    expect(serializeTerminal("t1", info)).toEqual({ data: "snapshot", cols: 120, rows: 40 });
    expect(info.preservedSnapshotLastAccessedAt).toBeUndefined();
  });

  it("serializeTerminalAsync yields null without logging when disposal clears the addon mid-flight", async () => {
    const addon = makeAddon();
    // Large buffer forces the async (deferred) serialize path.
    const info = makeTerminalInfo({
      headlessTerminal: {
        buffer: { active: { length: 2000 } },
      } as unknown as TerminalInfo["headlessTerminal"],
      serializeAddon: addon as unknown as TerminalInfo["serializeAddon"],
      preservedSnapshot: undefined,
    });

    const pending = serializeTerminalAsync("t1", info);
    // Simulate disposeHeadless() running before the deferred callback fires.
    info.serializeAddon = undefined;
    info.headlessTerminal = undefined;

    await expect(pending).resolves.toBeNull();
    expect(addon.serialize).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });
});

describe("serializeTerminalTail", () => {
  async function makeLiveTerminal(rows: number, output: string): Promise<TerminalInfo> {
    const { Terminal } = await import("@xterm/headless");
    const serializeModule = await import("@xterm/addon-serialize");
    const terminal = new Terminal({ cols: 40, rows, scrollback: 1000, allowProposedApi: true });
    const addon = new serializeModule.default.SerializeAddon();
    terminal.loadAddon(addon);
    await new Promise<void>((resolve) => terminal.write(output, resolve));
    return makeTerminalInfo({
      headlessTerminal: terminal as unknown as TerminalInfo["headlessTerminal"],
      serializeAddon: addon as unknown as TerminalInfo["serializeAddon"],
      preservedSnapshot: undefined,
    });
  }

  it("reads only the screen at tailRows 0 and flags the scrollback it left out", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\r\n");
    const info = await makeLiveTerminal(5, lines);

    const snapshot = serializeTerminalTail("t1", info, 0);

    expect(snapshot?.partial).toBe(true);
    expect(snapshot?.data).toContain("line 49");
    expect(snapshot?.data).toContain("line 45");
    expect(snapshot?.data).not.toContain("line 44");
  });

  it("serves the preserved snapshot for an exited terminal", () => {
    const preserved = { data: "final", cols: 80, rows: 24 };
    const info = makeTerminalInfo({ preservedSnapshot: preserved });
    expect(serializeTerminalTail("t1", info, 0)).toBe(preserved);
  });
});

describe("terminalSerialization mouse encoding (#18369)", () => {
  it("ends the in-thread mirror's snapshot on the SGR encoding its program set", async () => {
    const headless = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
    const addon = new SerializeAddon();
    headless.loadAddon(addon);
    trackMouseEncoding(headless);
    await new Promise<void>((resolve) => headless.write("\x1b[?1000h\x1b[?1006hhi", resolve));

    const info = makeTerminalInfo({
      headlessTerminal: headless as unknown as TerminalInfo["headlessTerminal"],
      serializeAddon: addon as unknown as TerminalInfo["serializeAddon"],
    });
    expect(serializeTerminal("t1", info)?.data.endsWith("\x1b[?1006h")).toBe(true);
    expect(serializeTerminalTail("t1", info, 10)?.data.endsWith("\x1b[?1006h")).toBe(true);
    headless.dispose();
  });

  it("keeps the encoding with tracking off and puts the cursor back after a scroll region", async () => {
    const headless = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    const addon = new SerializeAddon();
    headless.loadAddon(addon);
    trackMouseEncoding(headless);
    await new Promise<void>((resolve) =>
      headless.write("\x1b[?1000h\x1b[?1016h\x1b[?1000lhi\x1b[2;5r\x1b[4;7H", resolve)
    );

    const info = makeTerminalInfo({
      headlessTerminal: headless as unknown as TerminalInfo["headlessTerminal"],
      serializeAddon: addon as unknown as TerminalInfo["serializeAddon"],
    });
    expect(serializeTerminal("t1", info)?.data.endsWith("\x1b[?1016h\x1b[2;5r\x1b[4;7H")).toBe(
      true
    );
    expect(serializeTerminalTail("t1", info, 0)?.data.endsWith("\x1b[2;5r\x1b[4;7H")).toBe(true);
    // A persisted snapshot replays into a new session ahead of the restore banner.
    expect(serializeForPersistence(info, null, null)?.data.endsWith("\x1b[?1016h\x1b[2;5r")).toBe(
      true
    );
    headless.dispose();
  });
});
