import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTerminalIOHandlers } from "../terminalIO.js";
import type { HostContext } from "../types.js";

describe("batch-double-escape", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    let spawnedAt = 100;
    const ptyManager = {
      // A fresh object per read, as the real manager returns.
      getTerminal: vi.fn(() => ({ spawnedAt, wasKilled: false, isExited: false })),
      write: vi.fn(),
    };
    const handler = createTerminalIOHandlers({
      ptyManager,
      sendEvent: vi.fn(),
    } as unknown as HostContext)["batch-double-escape"]!;
    return {
      ptyManager,
      escape: (inputOwner?: unknown, writer?: unknown) =>
        handler({ type: "batch-double-escape", ids: ["t1"], inputOwner, writer } as never),
      restart: () => {
        spawnedAt = 200;
      },
    };
  }

  it("writes the second Escape to the spawn the first went to, after the gap", () => {
    const { ptyManager, escape } = setup();
    escape();
    expect(ptyManager.write.mock.calls).toEqual([["t1", "\x1b", undefined, undefined, undefined]]);
    vi.advanceTimersByTime(49);
    expect(ptyManager.write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(ptyManager.write.mock.calls).toEqual([
      ["t1", "\x1b", undefined, undefined, undefined],
      ["t1", "\x1b", undefined, undefined, undefined],
    ]);
  });

  // #16094: both Escapes are the assistant's, or its next keys would read the second as a person's.
  it("files both Escapes under the assistant that asked for them, and only a real owner", () => {
    const { ptyManager, escape } = setup();
    escape("principal-a");
    vi.advanceTimersByTime(50);
    escape("principal-b");
    vi.advanceTimersByTime(50);
    escape(7);
    vi.advanceTimersByTime(50);
    expect(ptyManager.write.mock.calls).toEqual([
      ["t1", "\x1b", undefined, "principal-a", undefined],
      ["t1", "\x1b", undefined, "principal-a", undefined],
      ["t1", "\x1b", undefined, "principal-b", undefined],
      ["t1", "\x1b", undefined, "principal-b", undefined],
      ["t1", "\x1b", undefined, undefined, undefined],
      ["t1", "\x1b", undefined, undefined, undefined],
    ]);
  });

  it("names who sent both Escapes (#18528)", () => {
    const { ptyManager, escape } = setup();
    const writer = { source: "person", broadcast: true };
    escape(undefined, writer);
    vi.advanceTimersByTime(50);
    expect(ptyManager.write.mock.calls.map((call) => call[4])).toEqual([writer, writer]);
  });

  // #14551: a restart under the same id in the gap is a new run that asked for no Escape.
  it("drops the second Escape when the terminal was restarted in the gap", () => {
    const { ptyManager, escape, restart } = setup();
    escape();
    restart();
    vi.advanceTimersByTime(50);
    expect(ptyManager.write).toHaveBeenCalledTimes(1);
  });
});
