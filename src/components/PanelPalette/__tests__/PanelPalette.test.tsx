// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PanelPalette, getPanelPaletteEnterLabel } from "../PanelPalette";
import { LISTBOX_PAGE_SIZE } from "@/hooks/useListboxCursor";
import type { PanelKindOption } from "@/hooks/usePanelPalette";

// jsdom lacks ResizeObserver (used by the palette's scroll-shadow hook) and
// scrollIntoView (called when the selected option changes).
beforeAll(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  Element.prototype.scrollIntoView = vi.fn();
});

vi.mock("@/store/panelStore", () => ({
  usePanelStore: (
    selector: (s: { panelIds: string[]; panelsById: Record<string, unknown> }) => unknown
  ) => selector({ panelIds: [], panelsById: {} }),
}));

vi.mock("@/store/panelLimitStore", () => ({
  usePanelLimitStore: (selector: (s: { hardLimit: number }) => unknown) =>
    selector({ hardLimit: 0 }),
}));

vi.mock("@/hooks/useKeybinding", () => ({
  useEffectiveCombo: () => undefined,
}));

const baseProps = {
  isOpen: true,
  totalResults: undefined,
  selectedIndex: 0,
  matchesById: new Map(),
  onQueryChange: vi.fn(),
  onSelectPrevious: vi.fn(),
  onSelectNext: vi.fn(),
  onSelect: vi.fn(),
  onConfirm: vi.fn(),
  onClose: vi.fn(),
};

const resumeResults: PanelKindOption[] = [
  { id: "agent:claude", name: "Claude", iconId: "claude", color: "#f80", category: "agent" },
  {
    id: "resume:a",
    name: "Resume: Fixing auth",
    iconId: "terminal",
    color: "#fff",
    category: "resume",
    worktreeName: "Feature X",
    isStale: false,
  },
  {
    id: "resume:b",
    name: "Resume: Old work",
    iconId: "terminal",
    color: "#fff",
    category: "resume",
    isStale: true,
  },
];

describe("PanelPalette resume section", () => {
  it("renders a flat resume section (no per-worktree sub-headers) when browsing", () => {
    render(<PanelPalette {...baseProps} query="" results={resumeResults} />);
    expect(screen.getByText("Resume Sessions")).toBeTruthy();
    // Rows render in journal order with no location headers between them.
    expect(screen.getByText("Resume: Fixing auth")).toBeTruthy();
    expect(screen.getByText("Resume: Old work")).toBeTruthy();
    expect(screen.queryByText("Feature X")).toBeNull();
  });

  it("shows a 'Worktree removed' badge on stale entries", () => {
    render(<PanelPalette {...baseProps} query="" results={resumeResults} />);
    expect(screen.getByText("Worktree removed")).toBeTruthy();
  });

  it("badges an unavailable tool with its reason and promises no Enter (#18436)", () => {
    const fileBrowser: PanelKindOption = {
      id: "file-browser",
      name: "File browser",
      iconId: "folder-tree",
      color: "#fff",
      category: "tool",
      unavailableReason: "Worktree deleted",
    };
    render(<PanelPalette {...baseProps} query="" results={[fileBrowser]} />);
    expect(screen.getByText("Worktree deleted")).toBeTruthy();
    expect(getPanelPaletteEnterLabel(fileBrowser)).toBeNull();
    expect(getPanelPaletteEnterLabel({ ...fileBrowser, unavailableReason: undefined })).toBe(
      "to open File browser"
    );
  });

  it("never uses role=group for headers (VoiceOver regression guard, #9006)", () => {
    // The palette renders through a portal, so query document.body, not the
    // render container.
    render(<PanelPalette {...baseProps} query="" results={resumeResults} />);
    const listbox = document.body.querySelector('[role="listbox"]')!;
    expect(listbox).toBeTruthy();
    expect(listbox.querySelectorAll('[role="group"]').length).toBe(0);
    // Section headers stay aria-hidden so they don't enter the option index.
    expect(listbox.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
  });

  it("flattens the list (no section headers) while searching", () => {
    render(<PanelPalette {...baseProps} query="fix" results={resumeResults} />);
    expect(screen.queryByText("Resume Sessions")).toBeNull();
    // The options themselves still render.
    expect(screen.getByText("Resume: Fixing auth")).toBeTruthy();
  });
});

describe("PanelPalette results region (#11431)", () => {
  it("forwards navigation from the region and resolves its active option", () => {
    const onSelectNext = vi.fn();
    const onConfirm = vi.fn();
    render(
      <PanelPalette
        {...baseProps}
        query=""
        results={resumeResults}
        onSelectNext={onSelectNext}
        onConfirm={onConfirm}
      />
    );
    const region = screen.getByRole("group", { name: "Panel types" });

    fireEvent.keyDown(region, { key: "ArrowDown" });
    fireEvent.keyDown(region, { key: "Enter" });

    expect(onSelectNext).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // A wrong id prefix here would silently break the announcement.
    const activeDescendant = region.getAttribute("aria-activedescendant");
    expect(activeDescendant).toBe(`panel-option-${resumeResults[0]!.id}`);
    expect(document.getElementById(activeDescendant!)).not.toBeNull();
  });
});

describe("PanelPalette panel origin (#12272)", () => {
  const toolResults: PanelKindOption[] = [
    {
      id: "browser",
      name: "Browser",
      iconId: "browser",
      color: "#aaa",
      category: "tool",
      description: "Cmd+B",
      origin: "builtin",
    },
    {
      id: "vendor.kind",
      name: "Vendor",
      iconId: "package",
      color: "#aaa",
      category: "tool",
      origin: "plugin",
    },
    {
      id: "project:proj-1/vendor/local",
      name: "Local",
      iconId: "package",
      color: "#aaa",
      category: "tool",
      description: "Cmd+L",
      origin: "project-plugin",
    },
  ];

  function optionNamed(name: string): HTMLElement {
    const node = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.startsWith(name)
    );
    if (!node) throw new Error(`no option named ${name}`);
    return node;
  }

  it("names a plugin tier on its own, and beside a shortcut when there is one", () => {
    render(<PanelPalette {...baseProps} query="" results={toolResults} />);

    expect(optionNamed("Vendor").textContent).toContain("Plugin");
    // Origin leads, so it is the half that survives a truncated line.
    expect(optionNamed("Local").textContent).toContain("Project plugin · Cmd+L");
  });

  it("leaves a built-in row showing only its shortcut", () => {
    render(<PanelPalette {...baseProps} query="" results={toolResults} />);

    // Exactly the shortcut, not merely containing it: a "Built-in · Cmd+B"
    // regression is the shape this has to reject, and it is the one the rule
    // against marking the default exists to prevent.
    const browser = optionNamed("Browser");
    expect(browser.textContent).toBe("BrowserCmd+B");
  });

  it("puts the origin in the option's computed accessible name", () => {
    // Through the role query, not textContent: an `aria-hidden` on the marker
    // would leave the text intact and silently take the origin away from the
    // only users who cannot see it.
    render(<PanelPalette {...baseProps} query="" results={toolResults} />);

    expect(screen.getByRole("option", { name: /Project plugin/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /\bPlugin\b/ })).toBeTruthy();
  });

  it("keeps the trailing badge for state, which outranks provenance", () => {
    render(
      <PanelPalette {...baseProps} query="" results={[{ ...toolResults[2]!, installed: false }]} />
    );

    const row = optionNamed("Local");
    expect(row.textContent).toContain("Not installed");
    expect(row.textContent).toContain("Project plugin");
  });

  it("still names the origin while searching", () => {
    render(<PanelPalette {...baseProps} query="loc" results={toolResults} />);

    expect(optionNamed("Local").textContent).toContain("Project plugin");
  });
});

describe("PanelPalette combobox popup relationship", () => {
  function combobox() {
    return document.querySelector('[role="combobox"]')!;
  }

  it("never claims an expanded popup whose listbox is not in the tree", () => {
    render(<PanelPalette {...baseProps} query="zzz" results={[]} />);
    const controls = combobox().getAttribute("aria-controls");
    const expanded = combobox().getAttribute("aria-expanded") === "true";
    const controlled = controls ? document.getElementById(controls) : null;
    expect(expanded ? controlled !== null : true).toBe(true);
    expect(controls === null || controlled !== null).toBe(true);
  });

  it("controls the rendered listbox once there are rows", () => {
    render(<PanelPalette {...baseProps} query="" results={resumeResults} />);
    const controls = combobox().getAttribute("aria-controls");
    expect(combobox().getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(controls!)?.getAttribute("role")).toBe("listbox");
  });
});

describe("PanelPalette Home/End", () => {
  const liveResults = resumeResults.filter((r) => !r.isStale);

  function Stateful() {
    const [selectedIndex, setSelectedIndex] = useState(1);
    return (
      <PanelPalette
        {...baseProps}
        query=""
        results={liveResults}
        selectedIndex={selectedIndex}
        onHoverIndex={setSelectedIndex}
      />
    );
  }

  it("jumps to the first and last row, and leaves Shift+End to the field", () => {
    render(<Stateful />);
    const field = document.querySelector<HTMLElement>('[role="combobox"]')!;
    const active = () => field.getAttribute("aria-activedescendant");
    const first = `panel-option-${liveResults[0]!.id}`;
    const last = `panel-option-${liveResults[liveResults.length - 1]!.id}`;

    expect(fireEvent.keyDown(field, { key: "End" })).toBe(false);
    expect(active()).toBe(last);
    expect(fireEvent.keyDown(field, { key: "Home" })).toBe(false);
    expect(active()).toBe(first);

    expect(fireEvent.keyDown(field, { key: "End", shiftKey: true })).toBe(true);
    expect(active()).toBe(first);
  });

  it("skips removed rows at either end", () => {
    const withStaleEnds: PanelKindOption[] = [
      { ...resumeResults[2]!, id: "resume:lead" },
      resumeResults[0]!,
      resumeResults[1]!,
      resumeResults[2]!,
    ];
    function StaleEnds() {
      const [selectedIndex, setSelectedIndex] = useState(1);
      return (
        <PanelPalette
          {...baseProps}
          query="x"
          results={withStaleEnds}
          selectedIndex={selectedIndex}
          onHoverIndex={setSelectedIndex}
        />
      );
    }
    render(<StaleEnds />);
    const field = document.querySelector<HTMLElement>('[role="combobox"]')!;
    const active = () => field.getAttribute("aria-activedescendant");

    fireEvent.keyDown(field, { key: "End" });
    expect(active()).toBe(`panel-option-${resumeResults[1]!.id}`);
    fireEvent.keyDown(field, { key: "Home" });
    expect(active()).toBe(`panel-option-${resumeResults[0]!.id}`);
  });
});

describe("PanelPalette IME composition (#15066)", () => {
  it("leaves Enter, arrows and Tab to the composition, then acts once it commits", () => {
    const onConfirm = vi.fn();
    const onSelectNext = vi.fn();
    const onSelectPrevious = vi.fn();
    render(
      <PanelPalette
        {...baseProps}
        query="に"
        results={resumeResults}
        onConfirm={onConfirm}
        onSelectNext={onSelectNext}
        onSelectPrevious={onSelectPrevious}
      />
    );
    const field = document.querySelector<HTMLElement>('[role="combobox"]')!;

    for (const key of ["Enter", "ArrowDown", "ArrowUp", "Tab"]) {
      expect(fireEvent.keyDown(field, { key, isComposing: true })).toBe(true);
      expect(fireEvent.keyDown(field, { key, keyCode: 229 })).toBe(true);
    }
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onSelectNext).not.toHaveBeenCalled();
    expect(onSelectPrevious).not.toHaveBeenCalled();

    fireEvent.keyDown(field, { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("PanelPalette Tab, page keys and staged Escape", () => {
  const many: PanelKindOption[] = Array.from({ length: 30 }, (_, i) => ({
    id: `tool:${i}`,
    name: `Tool ${i}`,
    iconId: "terminal",
    color: "#fff",
    category: "tool" as const,
  }));

  function field() {
    return document.querySelector<HTMLElement>('[role="combobox"]')!;
  }

  it("leaves Tab to native traversal instead of moving the selection", () => {
    const onSelectNext = vi.fn();
    const onSelectPrevious = vi.fn();
    render(
      <PanelPalette
        {...baseProps}
        query=""
        results={resumeResults}
        onSelectNext={onSelectNext}
        onSelectPrevious={onSelectPrevious}
      />
    );

    expect(fireEvent.keyDown(field(), { key: "Tab" })).toBe(true);
    fireEvent.keyDown(field(), { key: "Tab", shiftKey: true });
    expect(onSelectNext).not.toHaveBeenCalled();
    expect(onSelectPrevious).not.toHaveBeenCalled();
  });

  it("pages the cursor, stopping at the ends and on live rows", () => {
    const rows = [...many.slice(0, 29), { ...many[29]!, isStale: true }];
    function Stateful() {
      const [selectedIndex, setSelectedIndex] = useState(0);
      return (
        <PanelPalette
          {...baseProps}
          query="tool"
          results={rows}
          selectedIndex={selectedIndex}
          onHoverIndex={setSelectedIndex}
        />
      );
    }
    render(<Stateful />);
    const active = () => field().getAttribute("aria-activedescendant");

    expect(fireEvent.keyDown(field(), { key: "PageDown" })).toBe(false);
    const afterOnePage = active();
    expect(afterOnePage).not.toBe(`panel-option-${rows[0]!.id}`);
    expect(afterOnePage).not.toBe(`panel-option-${rows[1]!.id}`);

    for (let i = 0; i < 10; i++) fireEvent.keyDown(field(), { key: "PageDown" });
    expect(active()).toBe(`panel-option-${rows[28]!.id}`);

    for (let i = 0; i < 10; i++) fireEvent.keyDown(field(), { key: "PageUp" });
    expect(active()).toBe(`panel-option-${rows[0]!.id}`);

    expect(fireEvent.keyDown(field(), { key: "PageDown", shiftKey: true })).toBe(true);
    expect(active()).toBe(`panel-option-${rows[0]!.id}`);
  });

  it("clears a query on Escape from the results region before it closes", () => {
    const onQueryChange = vi.fn();
    const onClose = vi.fn();
    render(
      <PanelPalette
        {...baseProps}
        query="cla"
        results={resumeResults}
        onQueryChange={onQueryChange}
        onClose={onClose}
      />
    );

    const region = screen.getByRole("group", { name: "Panel types" });
    region.focus();
    fireEvent.keyDown(region, { key: "Escape" });

    expect(onQueryChange).toHaveBeenCalledWith("");
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());
  });

  it("closes on Escape from an empty field, once", () => {
    const onClose = vi.fn();
    render(<PanelPalette {...baseProps} query="" results={resumeResults} onClose={onClose} />);

    fireEvent.keyDown(field(), { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("counts a page in live rows, stepping over removed ones in between", () => {
    // Every third row is a removed worktree's session, so a page of live rows
    // spans more than a page of indexes.
    const rows = many.map((row, i) => (i % 3 === 2 ? { ...row, isStale: true } : row));
    const live = rows.flatMap((row, i) => (row.isStale ? [] : [i]));
    function Stateful() {
      const [selectedIndex, setSelectedIndex] = useState(live[1]!);
      return (
        <PanelPalette
          {...baseProps}
          query="tool"
          results={rows}
          selectedIndex={selectedIndex}
          onHoverIndex={setSelectedIndex}
        />
      );
    }
    render(<Stateful />);
    const active = () => field().getAttribute("aria-activedescendant");

    fireEvent.keyDown(field(), { key: "PageDown" });
    expect(active()).toBe(`panel-option-${rows[live[1 + LISTBOX_PAGE_SIZE]!]!.id}`);
    fireEvent.keyDown(field(), { key: "PageUp" });
    expect(active()).toBe(`panel-option-${rows[live[1]!]!.id}`);
  });
});
