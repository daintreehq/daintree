// @vitest-environment jsdom
import { act, fireEvent, render as renderBare, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GitStatus } from "@shared/types/git";
import type { WorkingTreeFileChange } from "@/lib/workingTreeDiff";
import { FileBrowserChangeSummary } from "../FileBrowserChangeSummary";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { VirtuosoMockContext } from "react-virtuoso";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

// The app root supplies the TooltipProvider. Triggers render inline; the
// content is left out so a disclosed label is not counted twice.
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  // Forwards its props like the real `asChild` trigger: a row's context-menu
  // trigger wraps this one and hands its handlers through it to the row.
  TooltipTrigger: ({
    children,
    asChild: _asChild,
    ...props
  }: {
    children: ReactElement;
    asChild?: boolean;
  }) => cloneElement(children, props),
}));

const ROW_HEIGHT = 24;
const VIEWPORT_HEIGHT = 480;

// The real virtualizer over a synthetic viewport, since jsdom measures nothing.
function Viewport({ children }: { children: ReactNode }) {
  return (
    <VirtuosoMockContext.Provider
      value={{ itemHeight: ROW_HEIGHT, viewportHeight: VIEWPORT_HEIGHT }}
    >
      {children}
    </VirtuosoMockContext.Provider>
  );
}

function render(ui: ReactElement) {
  return renderBare(ui, { wrapper: Viewport });
}

function change(
  relativePath: string,
  status: GitStatus,
  churn: { insertions?: number; deletions?: number } = {}
): WorkingTreeFileChange {
  return {
    path: `/repo/${relativePath}`,
    relativePath,
    status,
    insertions: churn.insertions ?? null,
    deletions: churn.deletions ?? null,
  };
}

function renderSummary(changes: WorkingTreeFileChange[], onSelect = vi.fn()) {
  render(<FileBrowserChangeSummary changes={changes} onSelect={onSelect} />);
  return onSelect;
}

describe("FileBrowserChangeSummary", () => {
  it("renders the changes in the order it is given", () => {
    renderSummary([
      change("src/big.ts", "modified"),
      change("src/small.ts", "modified"),
      change("docs/notes.md", "added"),
    ]);

    const rendered = screen
      .getAllByRole("button")
      .map((button) => /^Read (.+),/.exec(button.getAttribute("aria-label") ?? "")?.[1]);

    expect(rendered).toEqual(["src/big.ts", "src/small.ts", "docs/notes.md"]);
  });

  it("hands the worktree-relative path to the selection callback", () => {
    const onSelect = renderSummary([change("src/app.ts", "modified")]);

    screen.getByRole("button", { name: /src\/app\.ts/ }).click();

    expect(onSelect).toHaveBeenCalledWith("src/app.ts");
  });

  it("names each row by what activating it does, plus the status", () => {
    renderSummary([change("src/app.ts", "modified")]);

    expect(screen.getByRole("button", { name: "Read src/app.ts, Modified" })).toBeTruthy();
  });

  it("distinguishes statuses in the accessible name, not by colour alone", () => {
    renderSummary([change("src/new.ts", "added"), change("src/old.ts", "modified")]);

    expect(screen.getByRole("button", { name: /Added/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Modified/ })).toBeTruthy();
  });

  it("lists a deleted file but refuses to open it", () => {
    const onSelect = renderSummary([change("src/gone.ts", "deleted")]);
    const row = screen.getByRole("button", { name: /src\/gone\.ts/ });

    expect(row.getAttribute("aria-disabled")).toBe("true");

    row.click();

    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps a deleted row reachable by keyboard so its reason is discoverable", () => {
    renderSummary([change("src/gone.ts", "deleted")]);
    const row = screen.getByRole("button", { name: /deleted file isn't available to read/i });

    // aria-disabled, not `disabled` — a disabled button drops out of the tab
    // order and the explanation becomes unreachable.
    expect(row.hasAttribute("disabled")).toBe(false);
  });

  it("still opens readable siblings of a deleted file", () => {
    const onSelect = renderSummary([
      change("src/gone.ts", "deleted"),
      change("src/kept.ts", "modified"),
    ]);

    screen.getByRole("button", { name: /Read src\/kept\.ts/ }).click();

    expect(onSelect).toHaveBeenCalledWith("src/kept.ts");
  });

  it("shows churn only for the sides that actually moved", () => {
    renderSummary([
      change("src/grew.ts", "modified", { insertions: 12, deletions: 0 }),
      change("src/shrank.ts", "modified", { insertions: 0, deletions: 7 }),
    ]);

    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("-7")).toBeTruthy();
    expect(screen.queryByText("+0")).toBeNull();
    expect(screen.queryByText("-0")).toBeNull();
  });

  it("splits a nested path so the filename stays readable beside its folder", () => {
    renderSummary([change("src/panels/app.ts", "modified")]);

    expect(screen.getByText("src/panels/")).toBeTruthy();
    expect(screen.getByText("app.ts")).toBeTruthy();
  });

  it("renders a root-level file without an empty directory fragment", () => {
    renderSummary([change("README.md", "modified")]);

    expect(screen.getByText("README.md")).toBeTruthy();
    expect(screen.queryByText("/")).toBeNull();
  });

  it("keeps rows distinct when one path appears under two statuses", () => {
    // Staged and unstaged are separate rows for the same file; a path-only key
    // would collapse them and React would warn about duplicates.
    renderSummary([change("src/app.ts", "modified"), change("src/app.ts", "added")]);

    expect(screen.getAllByRole("button")).toHaveLength(2);
  });
});

describe("FileBrowserChangeSummary row menu", () => {
  function renderWithMenu(changes: WorkingTreeFileChange[]) {
    const menuFor = vi.fn((c: WorkingTreeFileChange) => (
      <ContextMenuItem>{`Menu for ${c.relativePath} (${c.status})`}</ContextMenuItem>
    ));
    // Inside a stand-in for the panel menu, which a row's own must outrank.
    render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div>
            <FileBrowserChangeSummary
              changes={changes}
              onSelect={vi.fn()}
              changeContextMenu={menuFor}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Panel item</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
    return menuFor;
  }

  it("opens the row's file menu instead of the panel's", async () => {
    renderWithMenu([change("src/app.ts", "modified")]);

    fireEvent.contextMenu(screen.getByRole("button", { name: /src\/app\.ts/ }));

    expect(await screen.findByText("Menu for src/app.ts (modified)")).toBeTruthy();
    expect(screen.queryByText("Panel item")).toBeNull();
  });

  it("gives a deleted row a menu too", async () => {
    renderWithMenu([change("src/gone.ts", "deleted")]);

    fireEvent.contextMenu(screen.getByRole("button", { name: /src\/gone\.ts/ }));

    expect(await screen.findByText("Menu for src/gone.ts (deleted)")).toBeTruthy();
  });

  it("describes the row that was clicked when a path is listed twice", async () => {
    renderWithMenu([change("src/app.ts", "modified"), change("src/app.ts", "added")]);

    fireEvent.contextMenu(screen.getAllByRole("button")[1]!);

    expect(await screen.findByText("Menu for src/app.ts (added)")).toBeTruthy();
    expect(screen.queryByText("Menu for src/app.ts (modified)")).toBeNull();
  });

  it("opens from the keyboard with Shift+F10", async () => {
    renderWithMenu([change("src/app.ts", "modified")]);
    const row = screen.getByRole("button", { name: /src\/app\.ts/ });

    expect(row.hasAttribute("data-row-menu")).toBe(true);
    act(() => {
      fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    });

    expect(await screen.findByText("Menu for src/app.ts (modified)")).toBeTruthy();
  });

  it("leaves the right-click to the panel when no menu is supplied", async () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div>
            <FileBrowserChangeSummary
              changes={[change("src/app.ts", "modified")]}
              onSelect={vi.fn()}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Panel item</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );

    const row = screen.getByRole("button", { name: /src\/app\.ts/ });
    expect(row.hasAttribute("data-row-menu")).toBe(false);

    fireEvent.contextMenu(row);

    expect(await screen.findByText("Panel item")).toBeTruthy();
  });
});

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
