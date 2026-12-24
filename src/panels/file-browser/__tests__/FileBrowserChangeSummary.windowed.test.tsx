// @vitest-environment jsdom
import { act, fireEvent, render as renderBare, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import { VirtuosoMockContext } from "react-virtuoso";
import type { GitStatus } from "@shared/types/git";
import type { WorkingTreeFileChange } from "@/lib/workingTreeDiff";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FileBrowserChangeSummary } from "../FileBrowserChangeSummary";

const ROW_HEIGHT = 24;
const VIEWPORT_HEIGHT = 480;

// The real virtualizer over a synthetic viewport, since jsdom measures nothing.
function Viewport({
  children,
  height = VIEWPORT_HEIGHT,
}: {
  children: ReactNode;
  height?: number;
}) {
  return (
    <TooltipProvider>
      <VirtuosoMockContext.Provider value={{ itemHeight: ROW_HEIGHT, viewportHeight: height }}>
        {children}
      </VirtuosoMockContext.Provider>
    </TooltipProvider>
  );
}

function render(ui: ReactElement) {
  return renderBare(ui, { wrapper: Viewport });
}

function change(relativePath: string, status: GitStatus): WorkingTreeFileChange {
  return {
    path: `/repo/${relativePath}`,
    relativePath,
    status,
    insertions: null,
    deletions: null,
  };
}

describe("FileBrowserChangeSummary with a huge change set (#18570)", () => {
  const COUNT = 35_000;
  // More than any window of a 480px viewport, and few enough that mounting a row
  // per file fails here rather than exhausting the test worker.
  const RENDER_BUDGET = 2_000;

  function changeSet(count = COUNT): WorkingTreeFileChange[] {
    return Array.from({ length: count }, (_, i) =>
      change(`src/file-${String(i).padStart(5, "0")}.ts`, i % 2 === 0 ? "deleted" : "modified")
    );
  }

  function budgetedMenu() {
    let builds = 0;
    return (c: WorkingTreeFileChange) => {
      builds += 1;
      if (builds > RENDER_BUDGET) throw new Error("built a menu for far more rows than fit");
      return <ContextMenuItem>{`Menu for ${c.relativePath}`}</ContextMenuItem>;
    };
  }

  function summary(changes: WorkingTreeFileChange[], menu = budgetedMenu()) {
    return (
      <FileBrowserChangeSummary changes={changes} onSelect={vi.fn()} changeContextMenu={menu} />
    );
  }

  const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-roving-row]"));
  const rowFor = (c: WorkingTreeFileChange) =>
    rows().find((row) => row.getAttribute("aria-label")?.includes(c.relativePath));
  const focusedLabel = () => document.activeElement?.getAttribute("aria-label") ?? "";

  it("mounts only what the viewport needs, whatever the size of the set", () => {
    const view = render(summary(changeSet(1_000)));
    const mounted = rows().length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted * ROW_HEIGHT).toBeLessThan(VIEWPORT_HEIGHT * 3);
    view.unmount();

    const huge = render(summary(changeSet()));
    expect(rows()).toHaveLength(mounted);
    huge.unmount();

    renderBare(<Viewport height={VIEWPORT_HEIGHT * 2}>{summary(changeSet())}</Viewport>);
    expect(rows().length).toBeGreaterThan(mounted);
  });

  it("says how many files changed, on screen and to assistive tech", () => {
    render(summary(changeSet()));

    expect(screen.getByText(`${COUNT.toLocaleString()} files`)).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items[0]!.getAttribute("aria-setsize")).toBe(String(COUNT));
    expect(items.map((item) => item.getAttribute("aria-posinset"))).toEqual(
      items.map((_, i) => String(i + 1))
    );
  });

  it("counts the untracked files the snapshot left out", () => {
    render(
      <FileBrowserChangeSummary
        changes={[change("src/app.ts", "modified")]}
        onSelect={vi.fn()}
        unlistedCount={4}
      />
    );

    expect(screen.getByText("5 files")).toBeTruthy();
    expect(screen.getByText("4 more untracked files not listed")).toBeTruthy();
  });

  it("says nothing about unlisted files when every one is listed", () => {
    render(summary(changeSet(3)));

    expect(screen.getByText("3 files")).toBeTruthy();
    expect(screen.queryByText(/not listed/)).toBeNull();
  });

  it("explains a deleted row in its tooltip when the keyboard lands on it", async () => {
    const changes = changeSet(1_000);
    render(summary(changes));

    act(() => rowFor(changes[0]!)!.focus());

    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "Deleted file isn't available to read"
    );
  });

  it("names a readable row's full path in its tooltip", async () => {
    const changes = changeSet(1_000);
    render(summary(changes));

    act(() => rowFor(changes[1]!)!.focus());

    expect((await screen.findByRole("tooltip")).textContent).toBe(changes[1]!.relativePath);
  });

  it("is one tab stop, from which the keyboard reaches every row", async () => {
    const changes = changeSet();
    render(summary(changes));
    const list = screen.getByRole("list", { name: "Changed files" });
    const root = list.closest<HTMLElement>("[data-virtuoso-scroller]")!.parentElement!;
    const stops = [root, ...root.querySelectorAll<HTMLElement>("button, [tabindex]")].filter(
      (el) => el.tabIndex >= 0
    );
    expect(stops).toEqual([rowFor(changes[0]!)]);

    act(() => stops[0]!.focus());
    // Past the mounted window, one row a press, deleted rows included.
    const steps = rows().length + 5;
    expect(rowFor(changes[steps]!)).toBeUndefined();
    for (let i = 1; i <= steps; i++) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      await waitFor(() => expect(focusedLabel()).toContain(changes[i]!.relativePath));
    }

    fireEvent.keyDown(document.activeElement!, { key: "End" });
    await waitFor(() => expect(focusedLabel()).toContain(changes.at(-1)!.relativePath));
    // The place in the whole set, not in the mounted window.
    expect(
      document.activeElement!.closest('[role="listitem"]')!.getAttribute("aria-posinset")
    ).toBe(String(COUNT));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    await waitFor(() => expect(focusedLabel()).toContain(changes[0]!.relativePath));
  });

  it("keeps an open menu and its row through a re-sort, then returns focus and catches up", async () => {
    const changes = changeSet(1_000);
    const target = changes[1]!;
    const view = render(summary(changes));
    const row = rowFor(target)!;
    act(() => row.focus());
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    const item = await screen.findByText(`Menu for ${target.relativePath}`);

    // The next snapshot sorts the row far below the window.
    const resorted = [...changes.filter((c) => c !== target), target];
    view.rerender(summary(resorted));
    expect(screen.queryByText(`Menu for ${target.relativePath}`)).toBeTruthy();
    expect(row.isConnected).toBe(true);

    let returnedTo: Element | null = null;
    row.addEventListener("focus", () => {
      returnedTo = document.activeElement;
    });
    fireEvent.keyDown(item, { key: "Escape" });

    await waitFor(() => expect(rowFor(target)).toBeUndefined());
    expect(returnedTo).toBe(row);
    // The list stands in for the row that left, so the arrows still work.
    expect(document.activeElement).not.toBe(document.body);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    await waitFor(() => expect(focusedLabel()).toContain(resorted.at(-2)!.relativePath));
  });

  it("holds a menu opened by mouse too, then shows the newest snapshot after a pick", async () => {
    const changes = changeSet(1_000);
    const target = changes[1]!;
    const view = render(summary(changes));
    const row = rowFor(target)!;
    // Chromium focuses a button on right-press; jsdom does not.
    act(() => row.focus());
    fireEvent.contextMenu(row);
    const item = await screen.findByText(`Menu for ${target.relativePath}`);

    const shrunk = [...changes.slice(2, 500), target];
    view.rerender(
      <FileBrowserChangeSummary
        changes={shrunk}
        onSelect={vi.fn()}
        changeContextMenu={budgetedMenu()}
        unlistedCount={7}
      />
    );
    // Rows and count describe one snapshot, never half of each.
    expect(screen.getByText(`${changes.length.toLocaleString()} files`)).toBeTruthy();
    expect(rowFor(target)).toBe(row);

    fireEvent.pointerDown(item);
    fireEvent.click(item, { detail: 1 });

    await waitFor(() => expect(screen.getByText(`${shrunk.length + 7} files`)).toBeTruthy());
    expect(screen.queryByText(`Menu for ${target.relativePath}`)).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("drops an open menu once its file no longer has that status", async () => {
    const changes = changeSet(1_000);
    const view = render(summary(changes));
    const target = changes[0]!;
    fireEvent.contextMenu(rowFor(target)!);
    await screen.findByText(`Menu for ${target.relativePath}`);

    // Deleted a moment ago, written again since.
    const recreated = change(target.relativePath, "modified");
    view.rerender(summary([recreated, ...changes.slice(1)]));

    await waitFor(() => expect(screen.queryByText(`Menu for ${target.relativePath}`)).toBeNull());
    expect(rowFor(recreated)!.getAttribute("aria-disabled")).toBe("false");
    view.rerender(summary(changes.slice(1, 500)));
    await waitFor(() => expect(screen.getByText("499 files")).toBeTruthy());
  });

  describe("when a row leaves with its menu open", () => {
    // Three rows of overscan above the scroller's top edge, as mid-scroll.
    const FIRST_IN_VIEW = 3;
    const SCROLLER_TOP = 100;
    const PAST_RECOVERY_MS = 50;

    afterEach(() => vi.restoreAllMocks());

    async function openMenuOnRow30(by: "keyboard" | "mouse") {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement
      ) {
        const index = this.closest<HTMLElement>("[data-item-index]")?.dataset.itemIndex;
        if (index !== undefined) {
          const top = SCROLLER_TOP + (Number(index) - FIRST_IN_VIEW) * ROW_HEIGHT;
          return new DOMRect(0, top, 300, ROW_HEIGHT);
        }
        return this.hasAttribute("data-virtuoso-scroller")
          ? new DOMRect(0, SCROLLER_TOP, 300, VIEWPORT_HEIGHT / 2)
          : new DOMRect(0, 0, 300, VIEWPORT_HEIGHT);
      });
      const changes = changeSet(1_000);
      const target = changes[30]!;
      const view = renderBare(<Viewport height={VIEWPORT_HEIGHT * 2}>{summary(changes)}</Viewport>);
      const row = rowFor(target)!;
      act(() => row.focus());
      if (by === "keyboard") fireEvent.keyDown(row, { key: "F10", shiftKey: true });
      else fireEvent.contextMenu(row);
      await screen.findByText(`Menu for ${target.relativePath}`);
      return { changes, target, view, row };
    }

    it.each(["keyboard", "mouse"] as const)(
      "moves focus to the first row in view after a status change (%s)",
      async (by) => {
        const { changes, target, view, row } = await openMenuOnRow30(by);
        const focus = vi.spyOn(HTMLElement.prototype, "focus");

        view.rerender(
          <Viewport height={VIEWPORT_HEIGHT * 2}>
            {summary(changes.map((c) => (c === target ? change(c.relativePath, "modified") : c)))}
          </Viewport>
        );

        await waitFor(() => expect(row.isConnected).toBe(false));
        await waitFor(() => expect(focusedLabel()).toContain(changes[FIRST_IN_VIEW]!.relativePath));
        // Only a keyboard user is owed the ring.
        expect(focus.mock.lastCall?.[0]).toEqual(
          by === "mouse" ? { preventScroll: true, focusVisible: false } : { preventScroll: true }
        );
        fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
        await waitFor(() =>
          expect(focusedLabel()).toContain(changes[FIRST_IN_VIEW + 1]!.relativePath)
        );
      }
    );

    it("picks from the newest rows when the pane shrinks past it", async () => {
      const { changes, view, row } = await openMenuOnRow30("keyboard");
      // Held back while the menu is open, and gone once the list is let go.
      const next = changes.filter((_, i) => i !== FIRST_IN_VIEW);

      view.rerender(<Viewport height={VIEWPORT_HEIGHT / 2}>{summary(next)}</Viewport>);

      await waitFor(() => expect(row.isConnected).toBe(false));
      await waitFor(() => expect(focusedLabel()).toContain(next[FIRST_IN_VIEW]!.relativePath));
    });

    it("leaves focus alone when something else has taken it", async () => {
      const { changes, target, view, row } = await openMenuOnRow30("keyboard");
      const elsewhere = document.createElement("button");
      document.body.append(elsewhere);

      view.rerender(
        <Viewport height={VIEWPORT_HEIGHT * 2}>
          {summary(changes.filter((c) => c !== target))}
        </Viewport>
      );
      act(() => elsewhere.focus());

      await waitFor(() => expect(row.isConnected).toBe(false));
      await act(() => new Promise((resolve) => setTimeout(resolve, PAST_RECOVERY_MS)));
      expect(document.activeElement).toBe(elsewhere);
      elsewhere.remove();
    });
  });
});
