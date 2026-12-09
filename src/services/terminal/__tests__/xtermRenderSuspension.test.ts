import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import {
  isXtermRenderSuspended,
  resumeXtermRender,
  suspendXtermRender,
} from "../xtermRenderSuspension";

type Entry = Pick<IntersectionObserverEntry, "isIntersecting" | "intersectionRatio">;

/**
 * Stand-in for xterm 6.1's RenderService: `_handleIntersectionChange` is the
 * only writer of `_isPaused`, and its IntersectionObserver calls it through
 * `this` — `deliver` models exactly that call so a wrapper installed on the
 * instance intercepts it the way the real observer's does. `frame` is the
 * render debouncer's animation frame, which xterm builds as
 * `(start, end) => this._renderRows(start, end)` and which never checks the
 * pause itself.
 */
function makeTerminal(initiallyPaused = false) {
  const renderService = {
    _isPaused: initiallyPaused,
    _needsFullRefresh: false,
    handled: [] as Entry[],
    rendered: [] as Array<[number, number]>,
    _handleIntersectionChange(entry: Entry) {
      this.handled.push({
        isIntersecting: entry.isIntersecting,
        intersectionRatio: entry.intersectionRatio,
      });
      this._isPaused = !entry.isIntersecting;
    },
    _renderRows(start: number, end: number) {
      this.rendered.push([start, end]);
    },
  };
  const refresh = vi.fn();
  const terminal = { _core: { _renderService: renderService }, rows: 24, refresh };
  const deliver = (isIntersecting: boolean) =>
    renderService._handleIntersectionChange({
      isIntersecting,
      intersectionRatio: isIntersecting ? 1 : 0,
    });
  const frame = (start: number, end: number) => renderService._renderRows(start, end);
  return { terminal: terminal as unknown as Terminal, renderService, refresh, deliver, frame };
}

describe("xtermRenderSuspension", () => {
  it("pauses the renderer through xterm's own transition", () => {
    const { terminal, renderService } = makeTerminal();

    expect(suspendXtermRender(terminal)).toBe(true);

    expect(renderService._isPaused).toBe(true);
    expect(renderService.handled).toEqual([{ isIntersecting: false, intersectionRatio: 0 }]);
    expect(isXtermRenderSuspended(terminal)).toBe(true);
  });

  it("keeps the pause when the observer reports the pane visible while suspended", () => {
    // A cached view's panes still intersect the viewport as far as Chromium
    // knows, and a terminal opened while cached gets its first delivery after
    // the suspend — neither may restart painting.
    const { terminal, renderService, deliver } = makeTerminal();
    suspendXtermRender(terminal);

    deliver(true);

    expect(renderService._isPaused).toBe(true);
  });

  it("resumes with a full repaint when the pane is on screen", () => {
    const { terminal, renderService, refresh } = makeTerminal();
    suspendXtermRender(terminal);

    resumeXtermRender(terminal);

    expect(renderService._isPaused).toBe(false);
    expect(refresh).toHaveBeenCalledWith(0, 23);
    expect(isXtermRenderSuspended(terminal)).toBe(false);
  });

  it("keeps painting held until every owner has let go (#14220)", () => {
    const { terminal, renderService, refresh } = makeTerminal();
    suspendXtermRender(terminal, "history-refill");
    suspendXtermRender(terminal);

    // The cached view coming back must not lift a refill's hold.
    resumeXtermRender(terminal);
    expect(renderService._isPaused).toBe(true);
    expect(refresh).not.toHaveBeenCalled();

    resumeXtermRender(terminal, "history-refill");
    expect(renderService._isPaused).toBe(false);
    expect(refresh).toHaveBeenCalledWith(0, 23);
    // One transition into the pause and one out, not one per owner.
    expect(renderService.handled).toHaveLength(2);
  });

  it("ignores a resume from an owner that holds no pause", () => {
    const { terminal, renderService } = makeTerminal();
    suspendXtermRender(terminal);

    resumeXtermRender(terminal, "history-refill");

    expect(renderService._isPaused).toBe(true);
  });

  it("resumes into the last real observation, so a pane that left the viewport stays paused", () => {
    const { terminal, renderService, refresh, deliver } = makeTerminal();
    suspendXtermRender(terminal);
    deliver(false);

    resumeXtermRender(terminal);

    expect(renderService._isPaused).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("never unpauses a pane xterm's own observer paused before the suspend", () => {
    const { terminal, renderService, refresh } = makeTerminal(true);
    suspendXtermRender(terminal);

    resumeXtermRender(terminal);

    expect(renderService._isPaused).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("treats resume without a suspend as a no-op", () => {
    const { terminal, renderService, refresh } = makeTerminal(true);

    resumeXtermRender(terminal);

    expect(renderService._isPaused).toBe(true);
    expect(renderService.handled).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("passes observations straight through once resumed", () => {
    const { terminal, renderService, deliver } = makeTerminal();
    suspendXtermRender(terminal);
    resumeXtermRender(terminal);

    deliver(false);
    expect(renderService._isPaused).toBe(true);
    deliver(true);
    expect(renderService._isPaused).toBe(false);
  });

  it("holds a frame xterm queued before the pause, and owes the full repaint (#18363)", () => {
    // A refresh requested just before a history replay suspends painting
    // fires on the next frame, after the reset, and would show the pane
    // blank or half replayed.
    const { terminal, renderService, frame } = makeTerminal();
    suspendXtermRender(terminal, "skip-history");

    frame(0, 23);

    expect(renderService.rendered).toEqual([]);
    expect(renderService._needsFullRefresh).toBe(true);
  });

  it("holds frames while an owner holds even after the pause flag was forced off", () => {
    // The reflow controller clears `_isPaused` around a reflow; the hold is
    // the owners', not the flag's.
    const { terminal, renderService, frame } = makeTerminal();
    suspendXtermRender(terminal, "skip-history");
    renderService._isPaused = false;

    frame(0, 23);

    expect(renderService.rendered).toEqual([]);
    expect(renderService._needsFullRefresh).toBe(true);
  });

  it("renders queued frames again once every owner has let go", () => {
    const { terminal, renderService, frame } = makeTerminal();
    frame(0, 1);
    suspendXtermRender(terminal, "skip-history");
    suspendXtermRender(terminal);
    resumeXtermRender(terminal);

    frame(2, 3);
    resumeXtermRender(terminal, "skip-history");
    frame(4, 5);

    expect(renderService.rendered).toEqual([
      [0, 1],
      [4, 5],
    ]);
  });

  it("is idempotent across repeated suspends", () => {
    const { terminal, renderService } = makeTerminal();
    suspendXtermRender(terminal);
    suspendXtermRender(terminal);

    expect(renderService.handled).toHaveLength(1);
  });

  it("fails closed when xterm's internals are missing", () => {
    const bare = { rows: 24, refresh: vi.fn() } as unknown as Terminal;
    const noHandler = {
      _core: { _renderService: { _isPaused: false } },
      rows: 24,
      refresh: vi.fn(),
    } as unknown as Terminal;

    expect(suspendXtermRender(bare)).toBe(false);
    expect(suspendXtermRender(noHandler)).toBe(false);
    expect(() => resumeXtermRender(bare)).not.toThrow();
    expect(isXtermRenderSuspended(noHandler)).toBe(false);
  });
});
