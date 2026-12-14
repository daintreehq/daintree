import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { logInfoMock } = vi.hoisted(() => ({ logInfoMock: vi.fn() }));

vi.mock("@/utils/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/logger")>();
  return { ...actual, logInfo: logInfoMock };
});

import { logRedrawAfterSwitch, REDRAW_AFTER_SWITCH_WINDOW_MS } from "../redrawAfterSwitch";
import { noteViewSwitch, resetSwitchTraceForTesting } from "@/utils/switchTrace";
import type { ManagedTerminal } from "../types";

function pane(overrides: Partial<ManagedTerminal> = {}): ManagedTerminal {
  return {
    isAltBuffer: true,
    runtimeAgentId: "claude",
    launchAgentId: "codex",
    terminal: { cols: 120, rows: 40 },
    ...overrides,
  } as unknown as ManagedTerminal;
}

describe("logRedrawAfterSwitch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    logInfoMock.mockClear();
    resetSwitchTraceForTesting();
  });

  afterEach(() => {
    resetSwitchTraceForTesting();
    vi.useRealTimers();
  });

  it("logs a Redraw inside the window with the switch and the pane's geometry", () => {
    noteViewSwitch("worktree");
    vi.advanceTimersByTime(2_400);

    logRedrawAfterSwitch("term-1", () => pane());

    expect(logInfoMock).toHaveBeenCalledOnce();
    expect(logInfoMock.mock.calls[0]?.[1]).toEqual({
      terminalId: "term-1",
      switchKind: "worktree",
      msSinceSwitch: 2_400,
      isAltBuffer: true,
      agentId: "claude",
      cols: 120,
      rows: 40,
    });
  });

  it("falls back to the launch agent, and to nulls for a pane it can't read", () => {
    noteViewSwitch("project");

    logRedrawAfterSwitch("term-1", () => pane({ runtimeAgentId: undefined }));
    logRedrawAfterSwitch("term-2", () => null);

    expect(logInfoMock.mock.calls[0]?.[1]).toMatchObject({
      switchKind: "project",
      agentId: "codex",
    });
    expect(logInfoMock.mock.calls[1]?.[1]).toMatchObject({
      terminalId: "term-2",
      isAltBuffer: null,
      agentId: null,
      cols: null,
      rows: null,
    });
  });

  it("stays silent, without reading the pane, outside the window or with no switch", () => {
    const readManaged = vi.fn(() => pane());

    logRedrawAfterSwitch("term-1", readManaged);
    noteViewSwitch("worktree");
    vi.advanceTimersByTime(REDRAW_AFTER_SWITCH_WINDOW_MS + 1);
    logRedrawAfterSwitch("term-1", readManaged);

    expect(logInfoMock).not.toHaveBeenCalled();
    expect(readManaged).not.toHaveBeenCalled();
  });

  it("never throws into the Redraw, whatever reading the pane does", () => {
    noteViewSwitch("worktree");

    expect(() =>
      logRedrawAfterSwitch("term-1", () => {
        throw new Error("pane gone");
      })
    ).not.toThrow();
    expect(logInfoMock).not.toHaveBeenCalled();
  });
});
