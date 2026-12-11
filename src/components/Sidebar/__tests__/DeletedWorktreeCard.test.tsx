// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import type { ReactNode } from "react";

// Each tab and session row owns a TerminalContextMenu, which reads the worktree
// store; its scoping is pinned in its own suite, so it is a passthrough here.
vi.mock("@/components/Terminal/TerminalContextMenu", () => ({
  TerminalContextMenu: ({ children }: { children?: unknown }) => <>{children as never}</>,
}));

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (children: ReactNode) => children };
});

vi.mock("@dnd-kit/sortable", () => ({
  SortableContext: ({ children }: { children: ReactNode }) => <>{children}</>,
  verticalListSortingStrategy: {},
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: () => {},
    setActivatorNodeRef: () => {},
    transform: null,
    transition: undefined,
    isDragging: false,
  }),
}));

vi.mock("@/components/DragDrop/SortableWorktreeTerminal", () => ({
  SortableWorktreeTerminal: ({ children }: { children: ReactNode }) => <>{children}</>,
  getAccordionDragId: (id: string) => `accordion-${id}`,
}));

vi.mock("@/components/Terminal/TerminalIcon", () => ({
  TerminalIcon: ({ className }: { className?: string }) => (
    <svg data-testid="terminal-row-icon" className={className} />
  ),
}));

// Only the component root reads this store, so its selector calls count the
// root's renders and nothing beneath it (#17051).
const rootRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/store/terminalPendingDestructiveActionStore", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/store/terminalPendingDestructiveActionStore")>();
  const store = actual.useTerminalPendingDestructiveActionStore;
  const counted = Object.assign((selector: Parameters<typeof store>[0]) => {
    rootRenders.count += 1;
    return store(selector);
  }, store);
  return { ...actual, useTerminalPendingDestructiveActionStore: counted };
});

import { usePanelStore } from "@/store/panelStore";
import { isPtyPanel, type PtyPanelData } from "@shared/types/panel";
import { useFleetArmingStore } from "@/store/fleetArmingStore";
import { usePreferencesStore, type DeletedWorktreeCleanupSeconds } from "@/store/preferencesStore";
import { useTerminalPendingDestructiveActionStore } from "@/store/terminalPendingDestructiveActionStore";
import { useWorktreeSelectionStore, type DeletedWorktree } from "@/store/worktreeStore";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DeletedWorktreeCard } from "../DeletedWorktreeCard";
import { WorktreeStoreContext } from "@/contexts/WorktreeStoreContext";
import { createWorktreeStore } from "@/store/createWorktreeStore";

function setPanels(
  entries: Array<{ id: string; worktreeId: string; location?: string; title?: string }>
): void {
  const panelsById: Record<string, unknown> = {};
  const panelIdsByWorktreeId: Record<string, string[]> = {};
  for (const entry of entries) {
    panelsById[entry.id] = {
      id: entry.id,
      kind: "terminal",
      title: entry.title ?? entry.id,
      worktreeId: entry.worktreeId,
      location: entry.location ?? "grid",
    };
    const bucket = panelIdsByWorktreeId[entry.worktreeId];
    if (bucket) bucket.push(entry.id);
    else panelIdsByWorktreeId[entry.worktreeId] = [entry.id];
  }
  usePanelStore.setState({
    panelIds: entries.map((e) => e.id),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    panelsById: panelsById as never,
    panelIdsByWorktreeId,
  });
}

// Classifies Tailwind bottom-border *width* utilities (`border-b`, `border-b-2`,
// and variant-prefixed forms like `hover:border-b`) rather than matching the
// class string, so the check keeps working as unrelated classes come and go.
// `border-b-0` is excluded because it removes the border rather than painting
// one, as are colour-only utilities like `border-b-border-default`.
function hasBottomBorderUtility(element: Element): boolean {
  return [...element.classList].some((className) => {
    const utility = className.split(":").at(-1);
    if (utility === "border-b") return true;
    if (utility?.startsWith("border-b-") !== true) return false;
    const value = utility.slice("border-b-".length);
    // Arbitrary widths (`border-b-[1px]`) paint a rule of their own; arbitrary
    // colours (`border-b-[#fff]`) only tint one some width utility declared.
    if (value.startsWith("[")) return !value.startsWith("[#");
    return /^\d+$/.test(value) && value !== "0";
  });
}

// Keyboard focus opens a Radix tooltip without any hover delay, which is also
// the path a native `title` could never offer.
function focusTimerTooltip(container: HTMLElement): string {
  const timer = container.querySelector<HTMLElement>(
    "[data-testid='deleted-worktree-countdown-seconds']"
  );
  if (!timer) throw new Error("countdown readout not rendered");
  act(() => {
    timer.focus();
  });
  return screen.getByRole("tooltip").textContent ?? "";
}

function renderCard(wt: DeletedWorktree = worktree) {
  return render(
    <TooltipProvider>
      <DeletedWorktreeCard worktree={wt} />
    </TooltipProvider>
  );
}

const worktree: DeletedWorktree = {
  id: "wt-1",
  title: "feature/login",
  path: "/repo/feature-login",
  deletedAt: 1000,
  expiresAt: null,
  holdReason: null,
  pinnedBeforeWorktreeId: null,
};

const originalSelectWorktree = useWorktreeSelectionStore.getState().selectWorktree;

beforeEach(() => {
  cleanup();
  useTerminalPendingDestructiveActionStore.getState().clear();
  useWorktreeSelectionStore.getState().reset();
  // reset() restores data fields only — undo any per-test action override.
  useWorktreeSelectionStore.setState({ selectWorktree: originalSelectWorktree });
  usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: 60 });
  setPanels([]);
});

// Patches a panel the way the status buffer does: a fresh object in a fresh
// `panelsById`, with every bucket array left as it was.
function patchPanel(id: string, fields: Partial<PtyPanelData>): void {
  act(() => {
    usePanelStore.setState((state) => {
      const panel = state.panelsById[id];
      if (!panel || !isPtyPanel(panel)) throw new Error(`no PTY panel ${id}`);
      return { panelsById: { ...state.panelsById, [id]: { ...panel, ...fields } } };
    });
  });
}

function streamOutput(id: string, line: number): void {
  patchPanel(id, {
    activityHeadline: `line ${line}`,
    activityStatus: "working",
    lastCommand: `make ${line}`,
  });
}

describe("DeletedWorktreeCard", () => {
  it("does not re-render while its own or any other terminal streams output", () => {
    setPanels([
      { id: "t1", worktreeId: "wt-1" },
      { id: "elsewhere", worktreeId: "wt-live" },
    ]);
    renderCard();
    const before = rootRenders.count;

    for (let line = 0; line < 3; line++) {
      streamOutput("t1", line);
      streamOutput("elsewhere", line);
    }

    expect(rootRenders.count).toBe(before);
    // The row still follows the stream: it subscribes to its panel itself.
    expect(screen.getByText("make 2")).toBeTruthy();
  });

  // The row no longer re-renders for a panel write, so the dismiss must read
  // the panels when it runs, not keep the ones it last rendered with.
  it("previews the panels as they are when the dismiss is clicked", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1", title: "Old name" }]);
    renderCard();
    const before = rootRenders.count;
    patchPanel("t1", { title: "New name" });
    expect(rootRenders.count).toBe(before);

    fireEvent.click(screen.getByRole("button", { name: "Close 1 panel" }));

    const pending = useTerminalPendingDestructiveActionStore.getState().pending;
    expect(pending?.preview).toEqual([
      {
        worktreeId: "wt-1",
        worktreeTitle: "feature/login",
        terminals: [{ terminalId: "t1", terminalTitle: "New name", hasRunningAgent: false }],
      },
    ]);
  });

  it("shows the last-known title, path, and Deleted badge", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    renderCard();

    expect(screen.getByText("feature/login")).toBeTruthy();
    expect(screen.getByText("Deleted")).toBeTruthy();
    expect(screen.getByText("/repo/feature-login")).toBeTruthy();
  });

  it("opens on its surviving terminals rather than a summary bar", () => {
    setPanels([
      { id: "t1", worktreeId: "wt-1", title: "claude" },
      { id: "t2", worktreeId: "wt-1", title: "shell" },
    ]);
    renderCard();

    // The terminals are the whole reason the row exists, so they show without
    // a second click — and without instructional copy in their place.
    expect(screen.queryByText("Drag terminals to another worktree")).toBeNull();
    expect(screen.getByText("claude")).toBeTruthy();
    expect(screen.getByText("shell")).toBeTruthy();
  });

  it("views a terminal on click instead of arming it for a fleet broadcast", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1", title: "claude" }]);
    usePanelStore.setState((s) => ({
      panelsById: {
        ...s.panelsById,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        t1: { ...s.panelsById.t1, detectedAgentId: "claude", agentState: "waiting" } as never,
      },
    }));
    const pingTerminal = vi.fn();
    usePanelStore.setState({ pingTerminal });
    renderCard();

    fireEvent.click(screen.getByText("claude"));

    expect(pingTerminal).toHaveBeenCalledWith("t1");
    expect(useFleetArmingStore.getState().armedIds.has("t1")).toBe(false);
  });

  it("selects the deleted worktree when the card is clicked", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const selectWorktree = vi.fn();
    useWorktreeSelectionStore.setState({ selectWorktree });
    renderCard();

    fireEvent.click(screen.getByRole("button", { name: "Select deleted worktree: feature/login" }));

    // Session-only selection: a ghost id must never become the persisted
    // restore target (deletedWorktrees does not survive restarts).
    expect(selectWorktree).toHaveBeenCalledWith("wt-1", { source: "focus" });
  });

  // Armed presence is owned by the bottom-edge-ownership block below, which
  // asserts the same thing plus where the fill sits in the tree.

  it("names the condition holding the countdown", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const { container } = renderCard({
      ...worktree,
      expiresAt: Date.now() + 40_000,
      holdReason: "agent",
    });

    const badge = container.querySelector("[data-testid='deleted-worktree-countdown-hold']");
    // A row that simply stops counting down reads as broken — it has to say
    // which condition is holding it.
    expect(badge?.textContent).toBeTruthy();
    expect(badge?.getAttribute("data-hold-reason")).toBe("agent");
    // The remaining stays visible alongside it, so the row still shows what it
    // is holding *at*.
    const readout = container.querySelector("[data-testid='deleted-worktree-countdown-seconds']");
    expect(readout?.textContent).toMatch(/^\d+s$/);
  });

  it("holds the readout on one value while the countdown is held", () => {
    vi.useFakeTimers();
    try {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      const base = 1_700_000_000_000;
      vi.setSystemTime(base);

      // A held row is pinned at whatever remained when the hold began, so every
      // sweep re-pins the deadline to `now + remaining`. `now` has advanced, so
      // that write is never a no-op and re-renders the card at the *sweep's*
      // phase, while the card's own 1Hz tick renders at its own. Deriving the
      // readout from the deadline therefore alternates between N and N+1
      // forever, which reads as broken in exactly the way this PR set out to
      // fix. Neither the TTL clamp nor the full-width snap absorbs it: a hold
      // pins mid-countdown, not at full.
      const pinnedRemainingMs = 38_000;
      const sweptAt = (at: number): DeletedWorktree => ({
        ...worktree,
        expiresAt: at + pinnedRemainingMs,
        holdReason: "agent",
        heldRemainingMs: pinnedRemainingMs,
      });

      const { container, rerender } = render(
        <TooltipProvider>
          <DeletedWorktreeCard worktree={sweptAt(base)} />
        </TooltipProvider>
      );
      const seconds = () =>
        container.querySelector("[data-testid='deleted-worktree-countdown-seconds']")?.textContent;
      const width = () =>
        container
          .querySelector("[data-testid='deleted-worktree-countdown']")
          ?.getAttribute("style");

      const steadySeconds = seconds();
      const steadyWidth = width();
      expect(steadySeconds).toMatch(/^\d+s$/);

      // Sweep phase 600ms, card-tick phase 0ms — advancing through both is what
      // makes the alternation observable.
      for (let cycle = 1; cycle <= 4; cycle += 1) {
        act(() => {
          vi.advanceTimersByTime(600);
        });
        rerender(
          <TooltipProvider>
            <DeletedWorktreeCard worktree={sweptAt(base + (cycle - 1) * 1000 + 600)} />
          </TooltipProvider>
        );
        expect(seconds()).toBe(steadySeconds);
        expect(width()).toBe(steadyWidth);

        act(() => {
          vi.advanceTimersByTime(400);
        });
        expect(seconds()).toBe(steadySeconds);
        expect(width()).toBe(steadyWidth);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // The freeze is captured during render, so releasing a hold is where the
  // capture can linger — the steady-state test above never releases, and a
  // snapshot that outlived its hold would pin the row forever.
  it("resumes counting down from the live deadline once the hold is released", () => {
    vi.useFakeTimers();
    try {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      const base = 1_700_000_000_000;
      vi.setSystemTime(base);
      const held: DeletedWorktree = {
        ...worktree,
        expiresAt: base + 38_000,
        holdReason: "agent",
      };

      const { container, rerender } = renderCard(held);
      const secondsValue = () =>
        Number.parseInt(
          container
            .querySelector("[data-testid='deleted-worktree-countdown-seconds']")
            ?.textContent?.replace("s", "") ?? "NaN",
          10
        );

      const frozen = secondsValue();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(secondsValue()).toBe(frozen);

      // Release: the captured snapshot must be dropped, not linger and keep the
      // row pinned at a value the deadline has long since moved past.
      rerender(
        <TooltipProvider>
          <DeletedWorktreeCard worktree={{ ...held, holdReason: null }} />
        </TooltipProvider>
      );
      expect(secondsValue()).toBeLessThan(frozen);

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(secondsValue()).toBeLessThan(frozen - 5);
    } finally {
      vi.useRealTimers();
    }
  });

  // A held readout is frozen, so a 1Hz tick behind it would only re-render the
  // row for nothing (#17051).
  it("runs no countdown interval while the countdown is held", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      const base = 1_700_000_000_000;
      vi.setSystemTime(base);
      const held: DeletedWorktree = {
        ...worktree,
        expiresAt: base + 38_000,
        holdReason: "agent",
      };
      const secondTicks = () => setIntervalSpy.mock.calls.filter(([, ms]) => ms === 1000).length;

      const { rerender } = renderCard(held);
      expect(secondTicks()).toBe(0);

      rerender(
        <TooltipProvider>
          <DeletedWorktreeCard worktree={{ ...held, holdReason: null }} />
        </TooltipProvider>
      );
      expect(secondTicks()).toBe(1);
    } finally {
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("clears the running interval as soon as a hold starts", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      const base = 1_700_000_000_000;
      vi.setSystemTime(base);
      const running: DeletedWorktree = { ...worktree, expiresAt: base + 38_000 };

      const { rerender } = renderCard(running);
      const tickIndex = setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === 1000);
      expect(tickIndex).toBeGreaterThanOrEqual(0);
      const handle: unknown = setIntervalSpy.mock.results[tickIndex]?.value;

      rerender(
        <TooltipProvider>
          <DeletedWorktreeCard worktree={{ ...running, holdReason: "agent" }} />
        </TooltipProvider>
      );
      expect(clearIntervalSpy).toHaveBeenCalledWith(handle);

      const before = rootRenders.count;
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(rootRenders.count).toBe(before);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // The sweep re-pins a held deadline to `now + remaining` on every pass while
  // the card's clock sleeps, so anything read against that sleeping clock
  // reads the whole hold as time left.
  // The sweep re-pins a held deadline to `now + remaining` on every pass while
  // the card's clock sleeps, so a readout derived from that deadline reads the
  // whole hold as time left. A held row shows what the sweep says it holds.
  describe("against the sweep's re-pinned deadline", () => {
    const base = 1_700_000_000_000;
    const sweptAt = (
      now: number,
      holdReason: DeletedWorktree["holdReason"],
      remaining = 38_000
    ): DeletedWorktree => ({
      ...worktree,
      expiresAt: now + remaining,
      holdReason,
      ...(holdReason !== null && { heldRemainingMs: remaining }),
    });
    const rerenderWith = (rerender: (ui: ReactNode) => void, wt: DeletedWorktree) =>
      rerender(
        <TooltipProvider>
          <DeletedWorktreeCard worktree={wt} />
        </TooltipProvider>
      );
    const seconds = (container: HTMLElement) =>
      container.querySelector("[data-testid='deleted-worktree-countdown-seconds']")?.textContent;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(base);
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the held remaining when the hold changes reason", () => {
      const { container, rerender } = renderCard(sweptAt(base, "agent"));
      expect(seconds(container)).toBe("38s");

      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      rerenderWith(rerender, sweptAt(base + 30_000, "confirm"));

      expect(seconds(container)).toBe("38s");
    });

    it("resumes from the held remaining, to the second, once the hold lifts", () => {
      const { container, rerender } = renderCard(sweptAt(base, "agent"));
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      rerenderWith(rerender, sweptAt(base + 30_000, null));
      expect(seconds(container)).toBe("38s");

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(seconds(container)).toBe("36s");
    });

    it("shows the full window the sweep re-arms a hold to when the TTL changes", () => {
      const { container, rerender } = renderCard(sweptAt(base, "agent"));
      act(() => {
        vi.advanceTimersByTime(30_000);
        usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: 300 });
      });
      rerenderWith(rerender, sweptAt(base + 30_000, "agent", 300_000));
      expect(seconds(container)).toBe("300s");

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      rerenderWith(rerender, sweptAt(base + 31_000, "agent", 300_000));
      expect(seconds(container)).toBe("300s");
    });

    // Changed and changed back between two passes, the sweep never sees a TTL
    // change, so it keeps the remaining it had; so must the row.
    it("keeps the held remaining through a TTL changed and changed back between sweeps", () => {
      const { container, rerender } = renderCard(sweptAt(base, "agent"));
      act(() => {
        usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: 300 });
      });
      act(() => {
        usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: 60 });
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      rerenderWith(rerender, sweptAt(base + 1000, "agent"));

      expect(seconds(container)).toBe("38s");
    });
  });

  it("names each hold condition in terms the user can act on", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const copyFor = (holdReason: DeletedWorktree["holdReason"]) => {
      const { container } = renderCard({
        ...worktree,
        expiresAt: Date.now() + 40_000,
        holdReason,
      });
      const label =
        container.querySelector("[data-testid='deleted-worktree-countdown-hold']")?.textContent ??
        "";
      const explanation = focusTimerTooltip(container);
      cleanup();
      return { label, explanation };
    };

    // The visible label is what carries the reason, so it has to actually name
    // the condition — swapped or generic copy would leave the row as opaque as
    // the bug being fixed.
    const agent = copyFor("agent");
    expect(agent.label.toLowerCase()).toContain("agent");
    expect(agent.explanation.toLowerCase()).toContain("agent");

    const drag = copyFor("drag");
    expect(drag.label.toLowerCase()).toContain("drag");
    expect(drag.explanation.toLowerCase()).toContain("drag");

    const confirm = copyFor("confirm");
    expect(confirm.label.toLowerCase()).toContain("confirm");
    expect(confirm.explanation.toLowerCase()).toContain("confirm");

    // Sentence case, no trailing period (CLAUDE.md microcopy).
    for (const { label } of [agent, drag, confirm]) {
      expect(label.endsWith(".")).toBe(false);
      expect(label.slice(1)).toBe(label.slice(1).toLowerCase());
    }
  });

  it("discloses the countdown through a themed tooltip, with no native title", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const { container } = renderCard({ ...worktree, expiresAt: Date.now() + 40_000 });

    const timer = container.querySelector("[data-testid='deleted-worktree-countdown-seconds']");
    expect(timer?.getAttribute("tabindex")).toBe("0");
    expect(focusTimerTooltip(container)).toMatch(/^Closes automatically in \d+s$/);
    expect(container.querySelector("[title]")).toBeNull();
  });

  it("says why the countdown is holding in its tooltip", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const { container } = renderCard({
      ...worktree,
      expiresAt: Date.now() + 40_000,
      heldRemainingMs: 38_000,
      holdReason: "drag",
    });

    expect(focusTimerTooltip(container)).toBe(
      "Auto-close is paused while a drag is in progress, holding at 38s"
    );
    expect(container.querySelector("[title]")).toBeNull();
    expect(
      screen.getByRole("timer", {
        name: "Auto-close is paused while a drag is in progress, holding at 38 seconds",
      })
    ).toBeTruthy();
  });

  it("opens the countdown tooltip on pointer hover too", () => {
    vi.useFakeTimers();
    try {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      const { container } = renderCard({ ...worktree, expiresAt: Date.now() + 40_000 });
      const timer = container.querySelector("[data-testid='deleted-worktree-countdown-seconds']")!;
      expect(screen.queryByRole("tooltip")).toBeNull();

      act(() => {
        fireEvent.pointerMove(timer, { pointerType: "mouse" });
        vi.advanceTimersByTime(1000);
      });

      expect(screen.getByRole("tooltip").textContent).toMatch(/^Closes automatically in \d+s$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no hold badge while the countdown is running", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const { container } = renderCard({ ...worktree, expiresAt: Date.now() + 40_000 });

    expect(container.querySelector("[data-testid='deleted-worktree-countdown-hold']")).toBeNull();
    expect(
      container
        .querySelector("[data-testid='deleted-worktree-countdown']")
        ?.getAttribute("data-held")
    ).toBeNull();
  });

  it("hides the hold badge along with the countdown when auto-cleanup is off", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: 0 });
    const { container } = renderCard({
      ...worktree,
      expiresAt: Date.now() + 40_000,
      holdReason: "drag",
    });

    expect(container.querySelector("[data-testid='deleted-worktree-countdown-hold']")).toBeNull();
    expect(container.querySelector("[data-testid='deleted-worktree-countdown']")).toBeNull();
  });

  // #11262: the card used to carry a `border-b` *and* an absolutely positioned
  // countdown bar. `bottom-0` resolves against the padding edge, so the bar
  // landed one border-width above the border and the two painted as a doubled
  // rule. The invariant these lock is structural, not cosmetic: exactly one
  // element owns the bottom edge in every state, and the countdown lives inside
  // it rather than beside it. jsdom can't measure the overlap that caused the
  // bug, so we assert the arrangement that makes it unrepresentable.
  describe("bottom-edge ownership (#11262)", () => {
    const bottomEdgeStates: Array<{
      name: string;
      wt: DeletedWorktree;
      cleanupSeconds: DeletedWorktreeCleanupSeconds;
      armed: boolean;
    }> = [
      { name: "unarmed", wt: worktree, cleanupSeconds: 60, armed: false },
      {
        name: "armed",
        wt: { ...worktree, expiresAt: Date.now() + 60_000 },
        cleanupSeconds: 60,
        armed: true,
      },
      {
        name: "deadline set but auto-cleanup disabled",
        wt: { ...worktree, expiresAt: Date.now() + 60_000 },
        cleanupSeconds: 0,
        armed: false,
      },
    ];

    for (const { name, wt, cleanupSeconds, armed } of bottomEdgeStates) {
      it(`keeps a single bottom rule while ${name}`, () => {
        setPanels([{ id: "t1", worktreeId: "wt-1" }]);
        usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: cleanupSeconds });
        const { container } = renderCard(wt);

        const card = container.querySelector("[data-deleted-worktree-id='wt-1']");
        if (!card) throw new Error("card did not render");

        // The card must not paint a border of its own — that border plus the
        // positioned track is precisely the doubling this fixes.
        expect(hasBottomBorderUtility(card)).toBe(false);

        const separators = card.querySelectorAll(
          ":scope > [data-testid='deleted-worktree-separator']"
        );
        expect(separators).toHaveLength(1);

        // The countdown must be nested in the separator. A regression that
        // reintroduces it as a sibling would still satisfy a naive
        // presence check, so assert the containment and the absence of a
        // second top-level bar separately.
        const separator = separators[0];
        if (!separator) throw new Error("separator did not render");
        expect(
          separator.querySelectorAll(":scope > [data-testid='deleted-worktree-countdown']")
        ).toHaveLength(armed ? 1 : 0);
        expect(
          card.querySelectorAll(":scope > [data-testid='deleted-worktree-countdown']")
        ).toHaveLength(0);
      });
    }

    it("keeps the track decorative rather than a second tooltip target", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      const { container } = renderCard({ ...worktree, expiresAt: Date.now() + 60_000 });

      const separator = container.querySelector("[data-testid='deleted-worktree-separator']");
      // A 1px strip is an unhittable hover target, and the seconds readout in
      // the header already carries the tooltip — a title here would be dead
      // weight that screen readers skip anyway.
      expect(separator?.getAttribute("aria-hidden")).toBe("true");
      expect(separator?.hasAttribute("title")).toBe(false);
      expect(
        container.querySelector("[data-testid='deleted-worktree-countdown']")?.hasAttribute("title")
      ).toBe(false);
      // The readout keeps its own tooltip, so the information is not lost.
      expect(focusTimerTooltip(container)).toContain("Closes automatically");
    });
  });

  // The fill's width is the only thing that makes the separator read as a
  // countdown, and `remainingFraction` is not a straight ratio: it clamps to
  // the configured TTL (the sweep re-extends the deadline out of phase with
  // this component's tick) and snaps the top ~1.5s to exactly full so a
  // deferred countdown holds steady instead of sawtoothing. Assert the
  // computed width, since every structural test above passes even if the fill
  // is permanently stuck at 0% or 100%.
  describe("countdown fill width", () => {
    function renderArmed(expiresAt: number, cleanupSeconds: DeletedWorktreeCleanupSeconds = 60) {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      usePreferencesStore.setState({ deletedWorktreeCleanupSeconds: cleanupSeconds });
      const { container } = renderCard({ ...worktree, expiresAt });
      return {
        width: container.querySelector<HTMLElement>("[data-testid='deleted-worktree-countdown']")
          ?.style.width,
        readout: container.querySelector("[data-testid='deleted-worktree-countdown-seconds']")
          ?.textContent,
      };
    }

    function fillWidth(
      expiresAt: number,
      cleanupSeconds: DeletedWorktreeCleanupSeconds = 60
    ): string | undefined {
      return renderArmed(expiresAt, cleanupSeconds).width;
    }

    it("holds at full while the sweep defers the deadline past the TTL", () => {
      // The sweep re-extends the deadline out of phase with this component's
      // tick, so a deadline beyond the TTL is normal and must read as full.
      // Assert the readout too: the width alone can't distinguish the clamp
      // from the snap-to-full branch, which would also yield 100% here.
      const { width, readout } = renderArmed(Date.now() + 90_000);
      expect(width).toBe("100%");
      expect(readout).toBe("60s");
    });

    it("snaps the opening moments to exactly full so a paused bar holds steady", () => {
      // Inside the ~1.5s snap window — a raw ratio would render just under 100%.
      expect(fillWidth(Date.now() + 59_200)).toBe("100%");
    });

    it("tracks the remaining fraction once the countdown is clear of the snap", () => {
      const width = fillWidth(Date.now() + 30_000);
      const percent = Number.parseFloat(width ?? "");
      // Tolerance absorbs the ms that elapse between arming and asserting.
      expect(percent).toBeGreaterThan(48);
      expect(percent).toBeLessThan(52);
    });

    it("drains to empty once the deadline has passed", () => {
      expect(fillWidth(Date.now() - 5_000)).toBe("0%");
    });
  });

  it("marks the card active when it is the active worktree", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
    const { container } = renderCard();

    expect(
      container.querySelector("[data-deleted-worktree-id='wt-1']")?.getAttribute("data-active")
    ).toBe("true");
  });

  describe("where new panels open (#18436)", () => {
    function renderInView(worktrees: Array<{ id: string; isMainWorktree?: boolean }>) {
      const view = createWorktreeStore();
      view.setState({
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the notice reads
        worktrees: new Map(
          worktrees.map((w) => [w.id, { ...w, name: w.id, branch: w.id }])
        ) as never,
        isInitialized: true,
      });
      return render(
        <WorktreeStoreContext.Provider value={view}>
          <TooltipProvider>
            <DeletedWorktreeCard worktree={worktree} />
          </TooltipProvider>
        </WorktreeStoreContext.Provider>
      );
    }
    const notice = (container: HTMLElement) =>
      container.querySelector("[data-testid='deleted-worktree-redirect-notice']")?.textContent ??
      null;

    it("says new panels open in main while the row is selected", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
      const { container } = renderInView([
        { id: "wt-feature" },
        { id: "wt-main", isMainWorktree: true },
      ]);
      expect(notice(container)).toBe("New panels open in the main worktree");
      // Read with the row's own control, so a keyboard user selecting it hears it.
      const select = screen.getByRole("button", { name: /Select deleted worktree/ });
      const describedBy = select.getAttribute("aria-describedby");
      expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(
        "New panels open in the main worktree"
      );
    });

    it("names the live worktree when there's no main", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
      const { container } = renderInView([{ id: "wt-other" }]);
      expect(notice(container)).toBe("New panels open in wt-other");
    });

    it("stays quiet when the row isn't selected, or nothing live is left", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-main" });
      const unselected = renderInView([{ id: "wt-main", isMainWorktree: true }]);
      expect(notice(unselected.container)).toBeNull();
      cleanup();

      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
      const empty = renderInView([]);
      expect(notice(empty.container)).toBeNull();
    });
  });

  it("omits trashed and overlay panels, matching what dismissing would close", () => {
    setPanels([
      { id: "t1", worktreeId: "wt-1", title: "claude" },
      { id: "t2", worktreeId: "wt-1", title: "binned", location: "trash" },
      { id: "t3", worktreeId: "wt-1", title: "assistant", location: "overlay" },
    ]);
    renderCard();

    expect(screen.queryByText("binned")).toBeNull();
    expect(screen.queryByText("assistant")).toBeNull();
    expect(screen.getByRole("button", { name: "Close 1 panel" })).toBeTruthy();
  });

  it("names the live terminal count on the dismiss button", () => {
    setPanels([
      { id: "t1", worktreeId: "wt-1" },
      { id: "t2", worktreeId: "wt-1" },
      { id: "t3", worktreeId: "wt-1" },
    ]);
    renderCard();

    expect(screen.getByRole("button", { name: "Close 3 panels" })).toBeTruthy();
  });

  it("requests a confirmation rather than closing terminals immediately", () => {
    setPanels([
      { id: "t1", worktreeId: "wt-1" },
      { id: "t2", worktreeId: "wt-1" },
    ]);
    renderCard();

    fireEvent.click(screen.getByRole("button", { name: "Close 2 panels" }));

    // Destructive tier D1: the click must only stage a confirm, never trash.
    const pending = useTerminalPendingDestructiveActionStore.getState().pending;
    expect(pending).toMatchObject({
      kind: "deletedWorktreeDismiss",
      targetCount: 2,
      worktreeId: "wt-1",
    });
    expect(usePanelStore.getState().panelsById["t1"]).toBeDefined();
  });

  it("does not select the worktree when the dismiss button is clicked", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const selectWorktree = vi.fn();
    useWorktreeSelectionStore.setState({ selectWorktree });
    renderCard();

    fireEvent.click(screen.getByRole("button", { name: "Close 1 panel" }));

    expect(selectWorktree).not.toHaveBeenCalled();
  });

  it("renders nothing once no terminals remain", () => {
    setPanels([{ id: "t1", worktreeId: "other" }]);
    const { container } = renderCard();

    expect(container.firstChild).toBeNull();
  });

  it("exposes no drop-target data, so terminals can never be dropped onto it", () => {
    setPanels([{ id: "t1", worktreeId: "wt-1" }]);
    const { container } = renderCard();

    // The card is identified by its own attribute and must not advertise the
    // worktree drop payload DndProvider gates on.
    expect(container.querySelector("[data-deleted-worktree-id='wt-1']")).toBeTruthy();
    expect(container.querySelector("[data-worktree-drop-target]")).toBeNull();
  });
});

describe("DeletedWorktreeCard — grouped (#11260)", () => {
  it("hides its own dismiss button so the group's bulk clear is the only one", () => {
    setPanels([
      { id: "t1", worktreeId: "wt-1" },
      { id: "t2", worktreeId: "wt-1" },
    ]);
    render(
      <TooltipProvider>
        <DeletedWorktreeCard worktree={worktree} showDismissAction={false} />
      </TooltipProvider>
    );

    expect(screen.queryByRole("button", { name: "Close 2 panels" })).toBeNull();
    // The rest of the card is unchanged — it still identifies its worktree.
    expect(screen.getByText("feature/login")).toBeTruthy();
  });
});
