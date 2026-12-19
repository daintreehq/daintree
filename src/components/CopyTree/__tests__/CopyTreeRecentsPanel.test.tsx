// @vitest-environment jsdom
/**
 * CopyTreeSubmenu — the Copy context submenu (#11733), hosted by the file
 * browser's File tree options since it left the main toolbar (#18514).
 *
 * The menu is what turned a silent one-click full copy into a two-stage
 * interaction, so what matters here is that the pinned entry stays reachable
 * at all times, that the recents faithfully reflect the project history they
 * are a shortcut into, and that the entry the menu anchors is never repeated
 * beneath itself.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, cleanup, fireEvent } from "@testing-library/react";

import type { CopyTreeHistoryRecord } from "@shared/types";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { primeRadix } from "@/components/ui/radix-loader";
import {
  CopyTreeSubmenu,
  formatRecentMeta,
  formatRecentTrailing,
  splitRecentName,
} from "../CopyTreeRecentsPanel";
import {
  useCopyTreeHistoryStore,
  _resetCopyTreeHistoryStoreForTest,
} from "@/store/copyTreeHistoryStore";

// Hoisted so the mock factory can reference the spy directly rather than
// through a closure that only resolves at mount time — a later edit to
// `init: initSpy` would otherwise become a TDZ collection failure.
const { initSpy, retrySpy } = vi.hoisted(() => ({ initSpy: vi.fn(), retrySpy: vi.fn() }));

vi.mock("@/store/copyTreeHistoryStore", async () => {
  const { create } = await import("zustand");
  const store = create<{
    records: CopyTreeHistoryRecord[];
    loading: boolean;
    error: boolean;
    init: () => void;
    retry: () => void;
  }>(() => ({
    records: [],
    loading: true,
    error: false,
    init: initSpy,
    retry: retrySpy,
  }));
  return {
    useCopyTreeHistoryStore: store,
    _resetCopyTreeHistoryStoreForTest: () =>
      store.setState({ records: [], loading: true, error: false }),
  };
});

beforeAll(async () => {
  await primeRadix();
});

function makeRecord(overrides: Partial<CopyTreeHistoryRecord> = {}): CopyTreeHistoryRecord {
  const id = overrides.id ?? "r1";
  return {
    id,
    dedupeKey: `key-${id}`,
    name: `Run ${id}`,
    // A recent worth listing is one that differs from the pinned action.
    // A record with no options IS the pinned "Copy full context" run, and the
    // menu drops it rather than listing the entry twice — so a fixture that
    // used `{}` here would be testing the filtered-out case by accident.
    options: { scopePaths: [`scope-${id}`] },
    source: "toolbar",
    worktreeId: "wt-1",
    stats: { fileCount: 3, totalSize: 2048 },
    createdAt: 0,
    lastUsedAt: 1_000,
    runCount: 1,
    ...overrides,
  };
}

function seed(records: CopyTreeHistoryRecord[]) {
  act(() => {
    useCopyTreeHistoryStore.setState({ records, loading: false });
  });
}

const noop = () => {};

/**
 * Mounted inside a real open menu, then the submenu opened from its trigger:
 * the submenu's content only exists while it is open, which is also what
 * keeps the history pull off the host menu's own opening.
 */
function renderMenu(
  props: Partial<React.ComponentProps<typeof CopyTreeSubmenu>> = {},
  onOpenChange?: (open: boolean) => void,
  { openSubmenu = true }: { openSubmenu?: boolean } = {}
) {
  const view = render(
    <TooltipProvider>
      <DropdownMenu open onOpenChange={onOpenChange}>
        <DropdownMenuTrigger>trigger</DropdownMenuTrigger>
        <DropdownMenuContent>
          <CopyTreeSubmenu
            copyLabel="Copy full context"
            onCopy={noop}
            onRunRecent={noop}
            onOpenContextSettings={noop}
            data-testid="copy-context-trigger"
            {...props}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </TooltipProvider>
  );
  if (openSubmenu) openCopySubmenu();
  return view;
}

function openCopySubmenu() {
  act(() => {
    fireEvent.click(screen.getByTestId("copy-context-trigger"));
  });
}

/** The recent entries only — never the pinned entry or the settings entry. */
function listedRecents(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-copy-tree-recent]"));
}

describe("CopyTreeSubmenu", () => {
  beforeEach(() => {
    initSpy.mockClear();
    retrySpy.mockClear();
    _resetCopyTreeHistoryStoreForTest();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("offers the full copy while history is still hydrating", () => {
    // The pinned entry is the old one-click behavior. Gating it behind the
    // history read would make the menu strictly slower than the button it
    // replaced.
    renderMenu();
    const pinned = screen.getByRole("menuitem", { name: /copy full context/i });
    expect(pinned.getAttribute("data-disabled")).toBeNull();
  });

  it("names the pinned entry after what the host copies", () => {
    // A re-rooted file browser copies only its folder, and says so.
    seed([]);
    renderMenu({ copyLabel: "Copy folder context" });
    screen.getByRole("menuitem", { name: "Copy folder context" });
    expect(screen.queryByRole("menuitem", { name: /copy full context/i })).toBeNull();
  });

  it("disables the copying entries while a copy is in flight or nothing can be copied", () => {
    seed([makeRecord({ id: "a", name: "src/auth" })]);
    const { unmount } = renderMenu({ busy: true });
    const pinned = () => screen.getByRole("menuitem", { name: /copy full context/i });
    const recent = () => listedRecents()[0]!;
    expect(pinned().getAttribute("data-disabled")).not.toBeNull();
    expect(recent().getAttribute("data-disabled")).not.toBeNull();
    // Settings stays reachable: changing what a copy contains needs no copy.
    expect(
      screen.getByRole("menuitem", { name: /context settings/i }).getAttribute("data-disabled")
    ).toBeNull();
    unmount();

    renderMenu({ onCopy: undefined, onRunRecent: undefined });
    expect(pinned().getAttribute("data-disabled")).not.toBeNull();
    expect(recent().getAttribute("data-disabled")).not.toBeNull();
  });

  it("renders every entry as a menuitem", () => {
    // The whole reason this is a DropdownMenu and not a panel: the primitive
    // owns arrow-key navigation, typeahead and close-time focus. A regression
    // to a plain button list would silently lose all three.
    seed([makeRecord({ name: "authentication stuff" })]);
    renderMenu();
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Copy full context"),
        expect.stringContaining("authentication stuff"),
        expect.stringContaining("Context settings"),
      ])
    );
  });

  it("offers no Context settings entry where there are no project settings to open", () => {
    // A scratch copies its root too (#13210), but Context settings is a
    // project page — opening it there would land on nothing, or on another
    // project's settings.
    seed([]);
    renderMenu({ onOpenContextSettings: undefined });
    const names = screen.getAllByRole("menuitem").map((item) => item.textContent ?? "");
    expect(names.some((name) => name.includes("Copy full context"))).toBe(true);
    expect(names.some((name) => name.includes("Context settings"))).toBe(false);
  });

  it("names the next action when the project has no history yet", () => {
    seed([]);
    renderMenu();
    // Empty-state convention: point at what to do, not at what is missing —
    // and at an action that can actually populate the list. It is a sentence
    // to read, not a switched-off command, so it is no menuitem at all.
    const empty = screen.getByText(/copy a folder to reuse/i);
    expect(empty.closest('[role="menuitem"]')).toBeNull();
    expect((empty.textContent ?? "").toLowerCase()).not.toContain("no recent");
  });

  it("tells a failed history read apart from an empty history, and retries in place", () => {
    act(() => {
      useCopyTreeHistoryStore.setState({ records: [], loading: false, error: true });
    });
    const onOpenChange = vi.fn();
    renderMenu({}, onOpenChange);
    expect(screen.queryByText(/copy a folder to reuse/i)).toBeNull();
    screen.getByText(/couldn.t load recent copies/i);
    const retry = screen.getByRole("menuitem", { name: /retry/i });
    retrySpy.mockImplementationOnce(() => {
      useCopyTreeHistoryStore.setState({ loading: true, error: false });
    });
    act(() => {
      fireEvent.click(retry);
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    // The menu asks to stay open for the answer: a plain select would close it.
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.queryByRole("menuitem", { name: /retry/i })).toBeNull();
    // Focus goes to the menu, not to a row that no longer exists.
    expect(document.activeElement?.getAttribute("role")).toBe("menu");
  });

  it("lists recents under a group named by its label", () => {
    seed([makeRecord()]);
    renderMenu();
    const group = screen.getByRole("group");
    const labelId = group.getAttribute("aria-labelledby");
    expect(labelId).toBeTruthy();
    expect(document.getElementById(labelId!)?.textContent).toBe("Recent");
    expect(group.querySelector("[data-copy-tree-recent]")).not.toBeNull();
  });

  it("surfaces only the five newest runs, in the order Main sent them", () => {
    // Main already sorts newest-first and caps the durable list; re-sorting
    // here would fight that, so the contract is "take the first five".
    seed(Array.from({ length: 8 }, (_, i) => makeRecord({ id: `r${i}` })));
    renderMenu();

    const listed = listedRecents().map((el) => el.textContent ?? "");
    expect(listed).toHaveLength(5);
    expect(listed[0]).toContain("Run r0");
    expect(listed[4]).toContain("Run r4");
    expect(screen.queryByText("Run r5")).toBeNull();
  });

  it("does not repeat the pinned action as the first recent", () => {
    // A full-context run records no options, so it is the entry above it,
    // not a separate thing to choose between.
    seed([
      makeRecord({ id: "d", name: "Full context", options: {} }),
      makeRecord({ id: "s", name: "src", options: { scopePaths: ["src"] } }),
    ]);
    renderMenu();

    const listed = listedRecents().map((el) => el.textContent ?? "");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toContain("src");
  });

  it("in a re-rooted tree, hides the copy of that folder and lists the full copy (#18514)", () => {
    // The pinned entry there copies the root folder, so that is the run it
    // repeats; the full copy is a different run.
    seed([
      makeRecord({ id: "d", name: "Full context", options: {} }),
      makeRecord({ id: "s", name: "src", options: { scopePaths: ["src"] } }),
      makeRecord({ id: "n", name: "src/a", options: { scopePaths: ["src/a"] } }),
    ]);
    renderMenu({ copyLabel: "Copy folder context", pinnedScopePath: "src" });

    const listed = listedRecents().map((el) => el.textContent ?? "");
    expect(listed).toHaveLength(2);
    expect(listed.some((t) => t.includes("Full context"))).toBe(true);
    expect(listed.some((t) => t.includes("src/a") || t.includes("/a"))).toBe(true);
  });

  it("keeps a run that only shares the default's NAME", () => {
    // The guard against deduplicating by label: a record called "Full context"
    // that carries a format or a filter is a genuinely different run.
    seed([makeRecord({ id: "m", name: "Full context", options: { modified: true } })]);
    renderMenu();
    expect(listedRecents()).toHaveLength(1);
  });

  it("spends the five-row cap on runs it will actually show", () => {
    // Filtering before the cap rather than after it: a default run among the
    // newest records must not consume a slot and leave the list one short.
    seed([
      makeRecord({ id: "d", options: {} }),
      ...Array.from({ length: 6 }, (_, i) => makeRecord({ id: `s${i}` })),
    ]);
    renderMenu();

    const listed = listedRecents().map((el) => el.textContent ?? "");
    expect(listed).toHaveLength(5);
    expect(listed[0]).toContain("Run s0");
  });

  it("keeps a run whose empty exclude or always list switches off the project defaults", () => {
    // `mergeCopyTreeOptions` backfills these two from project settings only
    // when they are undefined — an explicit `[]` is an override, not a default.
    seed([
      makeRecord({ id: "x", name: "no excludes", options: { exclude: [] } }),
      makeRecord({ id: "a", name: "no always", options: { always: [] } }),
    ]);
    renderMenu();
    expect(listedRecents()).toHaveLength(2);
  });

  it("treats a false flag the same as an absent one", () => {
    // The generator ignores `modified: false`, so a record carrying it is the
    // default run and must not be listed beneath the pinned entry.
    seed([makeRecord({ id: "f", options: { modified: false, scopeIgnoresIgnoreFiles: false } })]);
    renderMenu();
    expect(listedRecents()).toHaveLength(0);
  });

  it("pulls the history snapshot when the submenu opens, not when File tree options does", () => {
    // The host menu mounts the submenu's trigger every time it opens; only
    // Radix's presence boundary on the sub content keeps the store out of
    // every opening of an unrelated menu.
    seed([]);
    renderMenu({}, undefined, { openSubmenu: false });
    expect(initSpy).not.toHaveBeenCalled();

    openCopySubmenu();
    expect(initSpy).toHaveBeenCalledTimes(1);
  });

  it("puts the file count in the accessible name, not only the trailing slot", () => {
    // The trailing meta is aria-hidden by the primitive's design, so the
    // count would otherwise be invisible to assistive tech.
    seed([makeRecord({ name: "src", stats: { fileCount: 12, totalSize: 4096 } })]);
    renderMenu();
    const row = listedRecents()[0]!;
    expect(row.getAttribute("aria-label")).toContain("12 files");
  });

  it("hands the clicked record back untouched so its stored options replay intact", () => {
    // The whole point of the recents: whatever was captured — including nested
    // option objects — is what gets replayed. A copy or a re-derivation here
    // would be a silent behaviour change.
    const record = makeRecord({
      name: "scoped",
      options: { scopePaths: ["src", "docs"], format: "markdown", exclude: ["*.log"] },
    });
    const onRunRecent = vi.fn();
    seed([record]);
    renderMenu({ onRunRecent });

    fireEvent.click(listedRecents()[0]!);
    expect(onRunRecent).toHaveBeenCalledTimes(1);
    expect(onRunRecent.mock.calls[0]![0]).toBe(record);
  });

  it("routes the pinned entry to the copy callback", () => {
    const onCopy = vi.fn();
    seed([]);
    renderMenu({ onCopy });
    fireEvent.click(screen.getByRole("menuitem", { name: /copy full context/i }));
    expect(onCopy).toHaveBeenCalledTimes(1);
  });

  it("routes the settings entry to the settings callback", () => {
    const onOpenContextSettings = vi.fn();
    seed([]);
    renderMenu({ onOpenContextSettings });
    fireEvent.click(screen.getByRole("menuitem", { name: /context settings/i }));
    expect(onOpenContextSettings).toHaveBeenCalledTimes(1);
  });
});

describe("formatRecentMeta", () => {
  it("drops the size segment when the run recorded none", () => {
    // `totalSize` rides on the result's optional stats, so a run that reported
    // none must read as unknown rather than as zero bytes.
    const withSize = formatRecentMeta(
      makeRecord({ stats: { fileCount: 3, totalSize: 2048 } }),
      1_000
    );
    const withoutSize = formatRecentMeta(makeRecord({ stats: { fileCount: 3 } }), 1_000);

    expect(withSize.split(" · ")).toHaveLength(3);
    expect(withoutSize.split(" · ")).toHaveLength(2);
    expect(withoutSize).not.toMatch(/\d+\s?(B|KB|MB)/);
  });

  it("agrees with the byte formatter the rest of the app uses", async () => {
    const { formatBytes } = await import("@/lib/formatBytes");
    const meta = formatRecentMeta(makeRecord({ stats: { fileCount: 2, totalSize: 5000 } }), 1_000);
    expect(meta).toContain(formatBytes(5000));
  });

  it("singularizes a one-file run", () => {
    const one = formatRecentMeta(makeRecord({ stats: { fileCount: 1 } }), 1_000);
    const many = formatRecentMeta(makeRecord({ stats: { fileCount: 2 } }), 1_000);
    expect(one.startsWith("1 file ")).toBe(true);
    expect(many.startsWith("2 files")).toBe(true);
  });

  it("agrees with the relative-time formatter the rest of the app uses", async () => {
    // Asserting agreement rather than a wording: the row deliberately uses the
    // compact formatter the branch picker uses, and pinning the literal string
    // here would just be a copy of the implementation.
    const { formatTimeAgo } = await import("@/utils/timeAgo");
    const now = 3 * 60 * 60 * 1000;
    const meta = formatRecentMeta(makeRecord({ lastUsedAt: 0 }), now);
    expect(meta.endsWith(formatTimeAgo(0, now))).toBe(true);
  });

  it("names a non-default output format, and stays silent about the default one", async () => {
    const { DEFAULT_COPYTREE_FORMAT } = await import("@/lib/copyTreeFormat");
    const other = formatRecentMeta(makeRecord({ options: { format: "markdown" } }), 1_000);
    const dflt = formatRecentMeta(
      makeRecord({ options: { format: DEFAULT_COPYTREE_FORMAT } }),
      1_000
    );
    expect(other).toContain("markdown");
    expect(dflt).not.toContain(DEFAULT_COPYTREE_FORMAT);
    expect(other.split(" · ")).toHaveLength(dflt.split(" · ").length + 1);
  });

  it("keeps the trailing slot to what fits on one menu line", async () => {
    // The file count belongs to the accessible name; the visible slot carries
    // the size (what changes the decision) and the age (how a run is
    // recognised), and nothing that the full description does not also say.
    const record = makeRecord({
      stats: { fileCount: 3, totalSize: 2048 },
      options: { format: "markdown" },
    });
    const trailing = formatRecentTrailing(record, 1_000);
    const full = formatRecentMeta(record, 1_000);
    const { formatBytes } = await import("@/lib/formatBytes");
    expect(trailing).not.toContain("files");
    expect(trailing).not.toContain("markdown");
    expect(trailing.startsWith(formatBytes(2048))).toBe(true);
    // Everything the slot shows, the full description also says.
    for (const token of trailing.split(" · ")) expect(full).toContain(token);
  });
});

describe("splitRecentName", () => {
  it("pins a path's last segment, slash included, so it survives truncation", () => {
    expect(splitRecentName("src/components/Layout")).toEqual({
      head: "src/components",
      leaf: "/Layout",
    });
  });

  it("does not split on a trailing or leading slash alone", () => {
    expect(splitRecentName("src/")).toEqual({ head: "src/", leaf: "" });
    expect(splitRecentName("/root")).toEqual({ head: "/root", leaf: "" });
    expect(splitRecentName("a/b/")).toEqual({ head: "a", leaf: "/b/" });
  });

  it("leaves names without a path leaf whole", () => {
    expect(splitRecentName("Changed files only")).toEqual({
      head: "Changed files only",
      leaf: "",
    });
    expect(splitRecentName("docs")).toEqual({ head: "docs", leaf: "" });
    expect(splitRecentName("mcp-server + shared/types/ipc as markdown")).toEqual({
      head: "mcp-server + shared/types/ipc as markdown",
      leaf: "",
    });
  });

  it("joins back into the name it came from", () => {
    for (const name of ["a/b/c", "src/", "/root", "x y/z", "electron/services/mcp-server"]) {
      const { head, leaf } = splitRecentName(name);
      expect(head + leaf).toBe(name);
    }
  });
});
