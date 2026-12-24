// @vitest-environment jsdom
import { act, fireEvent, render as renderBare, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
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
function Viewport({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      <VirtuosoMockContext.Provider
        value={{ itemHeight: ROW_HEIGHT, viewportHeight: VIEWPORT_HEIGHT }}
      >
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

    render(summary(changeSet()));
    expect(rows()).toHaveLength(mounted);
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

  it("explains a deleted row in its tooltip when the keyboard lands on it", async () => {
    const changes = changeSet(1_000);
    render(summary(changes));

    act(() => rowFor(changes[0]!)!.focus());

    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "Deleted file isn't available to read"
    );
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

  it("follows new snapshots again once a menu has closed", async () => {
    const changes = changeSet(1_000);
    const view = render(summary(changes));
    fireEvent.contextMenu(rowFor(changes[1]!)!);
    const item = await screen.findByText(`Menu for ${changes[1]!.relativePath}`);
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByText(`Menu for ${changes[1]!.relativePath}`)).toBeNull()
    );

    view.rerender(summary(changes.slice(0, 500)));

    await waitFor(() => expect(screen.getByText("500 files")).toBeTruthy());
  });
});
