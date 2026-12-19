// @vitest-environment jsdom
/**
 * A person's Redraw flashes its pane every time (#18452). The real ContentPanel
 * renders here; only its store graph is stubbed.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, cleanup } from "@testing-library/react";

vi.mock("@/components/Terminal/TerminalContextMenu", () => ({
  TerminalContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/useWorktreeStore", () => ({
  useWorktreeStore: (selector: (s: { worktrees: Map<string, unknown> }) => unknown) =>
    selector({ worktrees: new Map() }),
  useWorktreeStoreOptional: (selector: (s: { worktrees: Map<string, unknown> }) => unknown) =>
    selector({ worktrees: new Map() }),
}));

vi.mock("@/hooks/useWorktreeColorMap", () => ({
  useWorktreeColorMap: () => ({}),
}));

vi.mock("@/components/DragDrop", () => ({
  useIsDragging: () => false,
}));

vi.mock("@/components/Layout/useDockBlockedState", () => ({
  useDockBlockedState: () => null,
}));

vi.mock("@/store", () => ({
  usePreferencesStore: (
    selector: (s: { showGridAgentHighlights: boolean; showAgentTaskTitles: boolean }) => unknown
  ) => selector({ showGridAgentHighlights: false, showAgentTaskTitles: true }),
  usePanelStore: (selector: (s: { panelsById: Record<string, unknown> }) => unknown) =>
    selector({ panelsById: {} }),
}));

import { ContentPanel } from "../ContentPanel";
import { emitTerminalRedrawFlash } from "@/services/terminal/redrawFlash";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function pane(id: string) {
  return (
    <ContentPanel
      id={id}
      title="Agent"
      kind="terminal"
      isFocused
      onFocus={() => {}}
      onClose={() => {}}
      onToggleMaximize={() => {}}
    >
      <div />
    </ContentPanel>
  );
}

const flashes = (container: HTMLElement) =>
  container.querySelectorAll('[data-testid="terminal-redraw-flash"]');

describe("ContentPanel Redraw flash", () => {
  it("flashes only the redrawn pane, and clears the flash afterwards", () => {
    vi.useFakeTimers();
    const target = render(pane("t-1"));
    const sibling = render(pane("t-2"));

    act(() => emitTerminalRedrawFlash("t-1"));

    expect(flashes(target.container)).toHaveLength(1);
    expect(flashes(sibling.container)).toHaveLength(0);

    act(() => vi.advanceTimersByTime(1000));
    expect(flashes(target.container)).toHaveLength(0);
  });

  it("restarts the flash for a Redraw pressed while one is still showing", () => {
    vi.useFakeTimers();
    const { container } = render(pane("t-1"));

    act(() => emitTerminalRedrawFlash("t-1"));
    const first = flashes(container)[0];
    act(() => vi.advanceTimersByTime(200));
    act(() => emitTerminalRedrawFlash("t-1"));
    const second = flashes(container)[0];

    // A new element replays the animation from its start.
    expect(flashes(container)).toHaveLength(1);
    expect(second).not.toBe(first);
    expect(second?.classList.contains("terminal-redraw-flash-overlay")).toBe(true);

    // Past the first flash's end, the second is still showing.
    act(() => vi.advanceTimersByTime(200));
    expect(flashes(container)).toHaveLength(1);

    act(() => vi.advanceTimersByTime(1000));
    expect(flashes(container)).toHaveLength(0);
  });
});
