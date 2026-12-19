// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockSearchablePaletteProps {
  query?: string;
  results?: unknown[];
  beforeList?: React.ReactNode;
  emptyContent?: React.ReactNode;
  [key: string]: unknown;
}

// Draws the sectioned body inside the mocked palette, so the component's own
// reveal effect sees a mounted listbox. Off by default: other tests render
// `renderBody` themselves.
const drawBodyInline = { current: false };

const lastSearchablePaletteProps: { current: MockSearchablePaletteProps | null } = {
  current: null,
};

// Capture the props passed to SearchablePalette and mirror its empty-state
// gating (only render `emptyContent` when the user hasn't typed a query, same
// as AppPaletteDialog.Empty's zero-data branch). Avoids dragging the full
// dialog/animation stack into a renderer-only unit test. Footer resolution
// mirrors SearchablePalette: getFooter > footer.
vi.mock("@/components/ui/SearchablePalette", () => ({
  SearchablePalette: (props: MockSearchablePaletteProps) => {
    lastSearchablePaletteProps.current = props;
    const query = props.query ?? "";
    const results = props.results ?? [];
    const showEmptyContent = results.length === 0 && query.trim() === "";
    const getFooter = props.getFooter as ((selected: unknown) => React.ReactNode) | undefined;
    const selectedIndex = (props.selectedIndex as number) ?? 0;
    const selectedItem = results[selectedIndex] ?? null;
    const footerNode = getFooter
      ? getFooter(selectedItem)
      : ((props.footer as React.ReactNode) ?? null);
    return (
      <div data-testid="searchable-palette">
        {(props.inputPrefix as React.ReactNode) ?? null}
        {props.beforeList ?? null}
        {drawBodyInline.current
          ? (props.renderBody as (() => React.ReactNode) | undefined)?.()
          : null}
        {showEmptyContent ? (
          props.emptyMessage ? (
            <p>{props.emptyMessage as string}</p>
          ) : (
            (props.emptyContent ?? null)
          )
        ) : null}
        {footerNode}
      </div>
    );
  },
}));

vi.mock("@/hooks/useAnimatedPresence", () => ({
  useAnimatedPresence: ({ isOpen }: { isOpen: boolean }) => ({
    isVisible: isOpen,
    shouldRender: isOpen,
  }),
}));

import { ActionPalette } from "./ActionPalette";
import type {
  ActionPaletteItem as ActionPaletteItemType,
  UseActionPaletteReturn,
} from "@/hooks/useActionPalette";
import { usePaletteStore } from "@/store/paletteStore";
import { usePreferencesStore } from "@/store/preferencesStore";
import { useActionPrefsStore } from "@/store/actionPrefsStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import type { ReactNode } from "react";

// The app root supplies the TooltipProvider. Triggers render inline; the
// content is left out so a disclosed label is not counted twice.
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function makeItem(id: string, title: string): ActionPaletteItemType {
  return {
    id,
    title,
    description: "",
    category: "General",
    enabled: true,
    danger: "safe",
    kind: "command",
    titleLower: title.toLowerCase(),
    categoryLower: "general",
    descriptionLower: "",
    titleAcronym: "",
    keywordsLower: [],
  };
}

const noop = () => {};
const noopPin = () => true;
const noopHide = () => {};

const baseProps = {
  isOpen: true as const,
  query: "",
  results: [] as ActionPaletteItemType[],
  totalResults: 0,
  selectedIndex: 0,
  isStale: false,
  sections: [] as UseActionPaletteReturn["sections"],
  close: noop,
  setQuery: noop,
  setSelectedIndex: noop,
  selectPrevious: noop,
  selectNext: noop,
  executeAction: noop,
  confirmSelection: noop,
  pinAction: noopPin,
  unpinAction: noop,
  hideAction: noopHide,
  argPrompt: null,
  argBack: () => {},
  onSearchProjects: noop,
};

function fireKey(
  key: string,
  options: {
    selectionStart?: number;
    selectionEnd?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
  } = {}
) {
  const onKeyDown = lastSearchablePaletteProps.current?.onKeyDown as
    | ((e: React.KeyboardEvent<HTMLInputElement>) => void)
    | undefined;
  if (!onKeyDown) throw new Error("onKeyDown not forwarded to SearchablePalette");
  let prevented = false;
  const currentTarget = {
    selectionStart: options.selectionStart ?? 0,
    selectionEnd: options.selectionEnd ?? 0,
  };
  const event = {
    key,
    metaKey: options.metaKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    altKey: options.altKey ?? false,
    currentTarget,
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {},
    get defaultPrevented() {
      return prevented;
    },
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  // The shell's order on the field: its own keys first, then the list chords.
  const onListKeyDown = lastSearchablePaletteProps.current?.onListKeyDown as
    | ((e: React.KeyboardEvent<HTMLElement>) => void)
    | undefined;
  act(() => {
    onKeyDown(event);
    if (!prevented) onListKeyDown?.(event);
  });
  return prevented;
}

/** A key on the results region, which hands the shell only the list keys. */
function fireRegionKey(key: string) {
  const onListKeyDown = lastSearchablePaletteProps.current?.onListKeyDown as
    | ((e: React.KeyboardEvent<HTMLElement>) => void)
    | undefined;
  let prevented = false;
  const event = {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {},
    get defaultPrevented() {
      return prevented;
    },
  } as unknown as React.KeyboardEvent<HTMLElement>;
  act(() => {
    onListKeyDown?.(event);
  });
  return prevented;
}

describe("ActionPalette", () => {
  beforeEach(() => {
    lastSearchablePaletteProps.current = null;
    usePaletteStore.setState({ activePaletteId: "action", promptHistoryHosts: 0 });
    // Real store, not a mock: the prefix hint's whole behaviour is that a
    // render writes state a later render reads, so a non-reactive fixture would
    // only ever prove the selector was called.
    usePreferencesStore.setState({ hasSeenActionPalettePrefixHint: false });
  });

  afterEach(() => {
    usePaletteStore.setState({ activePaletteId: null, promptHistoryHosts: 0 });
    usePreferencesStore.setState({ hasSeenActionPalettePrefixHint: false });
  });

  it("does not render the empty message when a typed query has zero matches", () => {
    render(<ActionPalette {...baseProps} query="zzzz" />);
    expect(screen.queryByText("No actions yet")).toBeNull();
  });

  it("shows the empty message when the registry exposes no eligible actions", () => {
    // No longer the empty-MRU state — that now browses the whole inventory.
    // This is the defensive case where there is genuinely nothing to list.
    render(<ActionPalette {...baseProps} />);
    expect(screen.getByText("No actions yet")).toBeTruthy();
  });

  it("keeps the sectioned body while a typed query's results are still catching up", () => {
    // Filtering lags the input, so the browse rows and their sections are both
    // still on screen for a frame after the first keystroke. Gating on `query`
    // would strip the headers off rows that still need them.
    render(
      <ActionPalette
        {...baseProps}
        query="al"
        results={[makeItem("a.action", "Alpha")]}
        totalResults={1}
        sections={[{ id: "category:general", label: "General", start: 0, count: 1 }]}
        isStale
      />
    );

    expect(typeof lastSearchablePaletteProps.current?.renderBody).toBe("function");
  });

  describe("sectioned body reveal", () => {
    const rows = [makeItem("a.one", "One"), makeItem("b.two", "Two"), makeItem("c.three", "Three")];
    const sections = [{ id: "category:general", label: "General", start: 0, count: 3 }];
    const realMatches = Element.prototype.matches;
    const realScrollIntoView = Element.prototype.scrollIntoView;
    let scrollIntoView: ReturnType<typeof vi.fn>;
    let hovered: Element | null = null;

    beforeEach(() => {
      drawBodyInline.current = true;
      hovered = null;
      scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof realScrollIntoView;
      // jsdom has no pointer, so `:hover` is stubbed onto the row being pointed at.
      Element.prototype.matches = function (this: Element, selector: string) {
        if (selector === ":hover") return this === hovered;
        return realMatches.call(this, selector);
      } as typeof realMatches;
    });

    afterEach(() => {
      drawBodyInline.current = false;
      Element.prototype.matches = realMatches;
      Element.prototype.scrollIntoView = realScrollIntoView;
    });

    const palette = (selectedIndex: number) => (
      <ActionPalette
        {...baseProps}
        results={rows}
        totalResults={rows.length}
        sections={sections}
        selectedIndex={selectedIndex}
      />
    );

    it("does not scroll a row the pointer just claimed, but does for a key-driven move", () => {
      const { container, rerender } = render(palette(0));
      const rowEl = (id: string) => container.querySelector(`[data-action-id="${id}"]`)!;
      scrollIntoView.mockClear();

      hovered = rowEl("b.two");
      fireEvent.pointerMove(hovered);
      rerender(palette(1));
      expect(scrollIntoView).not.toHaveBeenCalled();

      // A key step onto the row beneath a resting pointer still owes the reveal.
      hovered = rowEl("c.three");
      fireEvent.keyDown(document.body, { key: "ArrowDown" });
      rerender(palette(2));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(rowEl("c.three"));
    });
  });

  it("does NOT pass a renderBody callback when a query is typed", () => {
    render(
      <ActionPalette
        {...baseProps}
        query="al"
        results={[makeItem("a.action", "Alpha")]}
        totalResults={1}
      />
    );

    expect(lastSearchablePaletteProps.current?.renderBody).toBeUndefined();
  });

  it("shows the Commands chip when '>' is typed into an empty query", () => {
    render(<ActionPalette {...baseProps} />);
    const prevented = fireKey(">");
    expect(prevented).toBe(true);
    expect(screen.getByText("Commands")).toBeTruthy();
  });

  it("does not surface a chip when a recognized prefix is typed mid-query", () => {
    render(<ActionPalette {...baseProps} query="search" />);
    const prevented = fireKey(">");
    expect(prevented).toBe(false);
    expect(screen.queryByText("Commands")).toBeNull();
  });

  it("routes '@' to the worktree palette via paletteStore", () => {
    render(<ActionPalette {...baseProps} />);
    const prevented = fireKey("@");
    expect(prevented).toBe(true);
    expect(usePaletteStore.getState().activePaletteId).toBe("worktree");
  });

  it("routes '#' to the panel palette", () => {
    render(<ActionPalette {...baseProps} />);
    fireKey("#");
    expect(usePaletteStore.getState().activePaletteId).toBe("panel");
  });

  it("routes ':' to the prompt-history palette while a composer hosts it", () => {
    usePaletteStore.getState().registerPromptHistoryHost();
    render(<ActionPalette {...baseProps} />);
    expect(fireKey(":")).toBe(true);
    expect(usePaletteStore.getState().activePaletteId).toBe("prompt-history");
  });

  it("leaves ':' unprevented, to be typed, when no composer hosts prompt history", () => {
    render(<ActionPalette {...baseProps} />);
    const requestsBefore = usePaletteStore.getState().openRequestId;

    expect(fireKey(":")).toBe(false);

    // Nothing named a palette that nothing draws: this one is still the open
    // one, and no request is left for a composer that mounts later to answer.
    expect(usePaletteStore.getState().activePaletteId).toBe("action");
    expect(usePaletteStore.getState().openRequestId).toBe(requestsBefore);
  });

  it("routes ':' while any host remains, and stops once the last is gone", () => {
    const first = usePaletteStore.getState().registerPromptHistoryHost();
    const second = usePaletteStore.getState().registerPromptHistoryHost();
    render(<ActionPalette {...baseProps} />);
    const backToAction = () => act(() => usePaletteStore.getState().openPalette("action"));

    // Two composers at once, as when history moves between them.
    expect(fireKey(":")).toBe(true);
    expect(usePaletteStore.getState().activePaletteId).toBe("prompt-history");
    backToAction();

    act(() => {
      first();
      // A disposer that runs twice must not take the other host's count with it.
      first();
    });
    expect(usePaletteStore.getState().promptHistoryHosts).toBe(1);
    expect(fireKey(":")).toBe(true);
    expect(usePaletteStore.getState().activePaletteId).toBe("prompt-history");
    backToAction();

    act(() => second());
    expect(fireKey(":")).toBe(false);
    expect(usePaletteStore.getState().activePaletteId).toBe("action");
  });

  it("hands '/' to the switcher's controller with no text, not straight to the store slot", () => {
    const onSearchProjects = vi.fn();
    render(<ActionPalette {...baseProps} onSearchProjects={onSearchProjects} />);
    const requestsBefore = usePaletteStore.getState().openRequestId;

    expect(fireKey("/")).toBe(true);

    expect(onSearchProjects).toHaveBeenCalledTimes(1);
    expect(onSearchProjects).toHaveBeenCalledWith("");
    // The slot is the controller's to take: writing it here opened nothing
    // while the toolbar dropdown had left the controller in dropdown mode.
    expect(usePaletteStore.getState().activePaletteId).toBe("action");
    expect(usePaletteStore.getState().openRequestId).toBe(requestsBefore);
  });

  it("keeps the projects hint's promise: Enter hands a path-shaped query to the project switcher", () => {
    const onSearchProjects = vi.fn();
    render(
      <ActionPalette
        {...baseProps}
        query="work/api"
        results={[]}
        totalResults={0}
        onSearchProjects={onSearchProjects}
      />
    );
    expect(fireKey("Enter")).toBe(true);
    expect(onSearchProjects).toHaveBeenCalledTimes(1);
    expect(onSearchProjects).toHaveBeenCalledWith("work/api");

    // Tab reaches the results region, and Enter there keeps the same promise.
    expect(fireRegionKey("Enter")).toBe(true);
    expect(onSearchProjects).toHaveBeenCalledTimes(2);
  });

  describe("leaves Enter alone on a path-shaped query when projects aren't offered", () => {
    it.each([
      ["a matching action", { results: [makeItem("a.action", "Alpha")], totalResults: 1 }],
      ["results still catching up", { isStale: true }],
      [
        "a plugin command's argument field",
        {
          argPrompt: {
            actionTitle: "Open",
            fieldTitle: "Path",
            step: 1,
            total: 1,
            kind: "string" as const,
          },
        },
      ],
    ])("with %s", (_label, overrides) => {
      const onSearchProjects = vi.fn();
      render(
        <ActionPalette
          {...baseProps}
          query="work/api"
          onSearchProjects={onSearchProjects}
          {...overrides}
        />
      );
      expect(fireKey("Enter")).toBe(false);
      expect(onSearchProjects).not.toHaveBeenCalled();
      expect(usePaletteStore.getState().activePaletteId).toBe("action");
    });

    it("inside the commands scope", () => {
      const onSearchProjects = vi.fn();
      const { rerender } = render(
        <ActionPalette {...baseProps} onSearchProjects={onSearchProjects} />
      );
      fireKey(">");
      rerender(
        <ActionPalette {...baseProps} query="work/api" onSearchProjects={onSearchProjects} />
      );
      expect(fireKey("Enter")).toBe(false);
      expect(onSearchProjects).not.toHaveBeenCalled();
    });
  });

  it("draws no footer band over an empty result list it can't act on", () => {
    render(<ActionPalette {...baseProps} query="qqxzv" results={[]} totalResults={0} />);
    expect(screen.queryByText(/^to /)).toBeNull();
    // The band itself, not just its text: an empty wrapper still draws the
    // footer's rule and fill.
    expect(document.querySelector('[class*="palette-footer"]')).toBeNull();
  });

  it("offers no Enter hint on a row Enter won't run", () => {
    const disabled = { ...makeItem("d.action", "Delta"), enabled: false };
    render(<ActionPalette {...baseProps} query="del" results={[disabled]} totalResults={1} />);
    // Every hint reads "to …", so the row's own pin chord still does; what must
    // be missing is the Enter key and the verb it would have named.
    expect(screen.queryByText("to delta")).toBeNull();
    const caps = Array.from(document.querySelectorAll("kbd"), (kbd) => kbd.textContent);
    expect(caps).not.toContain("Enter");
  });

  it("names the selected command in commands mode rather than a generic verb", () => {
    render(
      <ActionPalette
        {...baseProps}
        results={[makeItem("a.action", "Alpha run")]}
        totalResults={1}
      />
    );
    fireKey(">");
    // jsdom reports no Mac platform, so the keys are spelled out.
    const capsOf = (label: string) =>
      Array.from(
        screen.getByText(label).parentElement!.querySelectorAll("kbd"),
        (kbd) => kbd.textContent
      );
    expect(capsOf("to alpha run")).toEqual(["Enter"]);
    expect(capsOf("to exit scope")).toEqual(["Backspace"]);
  });

  it("offers Backspace to exit the scope only while Backspace would do that", () => {
    const { rerender } = render(
      <ActionPalette
        {...baseProps}
        results={[makeItem("a.action", "Alpha run")]}
        totalResults={1}
      />
    );
    fireKey(">");
    expect(screen.getByText("to exit scope")).toBeTruthy();
    rerender(
      <ActionPalette
        {...baseProps}
        query="git"
        results={[makeItem("a.action", "Alpha run")]}
        totalResults={1}
      />
    );
    expect(screen.queryByText("to exit scope")).toBeNull();
  });

  it("does not surface the projects hint when results exist", () => {
    render(
      <ActionPalette
        {...baseProps}
        query="src/foo"
        results={[makeItem("a.action", "Alpha")]}
        totalResults={1}
      />
    );
    expect(screen.queryByText("to search projects")).toBeNull();
  });

  it("pops the chip on Backspace when the cursor sits at position 0", () => {
    render(<ActionPalette {...baseProps} />);
    fireKey(">");
    expect(screen.getByText("Commands")).toBeTruthy();

    const prevented = fireKey("Backspace", { selectionStart: 0, selectionEnd: 0 });
    expect(prevented).toBe(true);
    expect(screen.queryByText("Commands")).toBeNull();
  });

  it("leaves Backspace alone when the cursor is not at position 0", () => {
    render(<ActionPalette {...baseProps} />);
    fireKey(">");
    expect(screen.getByText("Commands")).toBeTruthy();

    const prevented = fireKey("Backspace", { selectionStart: 3, selectionEnd: 3 });
    expect(prevented).toBe(false);
    expect(screen.getByText("Commands")).toBeTruthy();
  });

  it("does not pop the chip when Backspace spans a selection that starts at 0", () => {
    render(<ActionPalette {...baseProps} />);
    fireKey(">");
    expect(screen.getByText("Commands")).toBeTruthy();

    const prevented = fireKey("Backspace", { selectionStart: 0, selectionEnd: 3 });
    expect(prevented).toBe(false);
    expect(screen.getByText("Commands")).toBeTruthy();
  });

  it("clears the active mode when the palette closes", () => {
    const { rerender } = render(<ActionPalette {...baseProps} />);
    fireKey(">");
    expect(screen.getByText("Commands")).toBeTruthy();

    rerender(<ActionPalette {...baseProps} isOpen={false} />);
    rerender(<ActionPalette {...baseProps} isOpen={true} />);
    expect(screen.queryByText("Commands")).toBeNull();
  });

  it("rejects prefix routing when modifier keys are held", () => {
    const onSearchProjects = vi.fn();
    render(<ActionPalette {...baseProps} onSearchProjects={onSearchProjects} />);

    expect(fireKey(">", { metaKey: true })).toBe(false);
    expect(usePaletteStore.getState().activePaletteId).toBe("action");

    expect(fireKey("@", { ctrlKey: true })).toBe(false);
    expect(usePaletteStore.getState().activePaletteId).toBe("action");

    expect(fireKey("/", { altKey: true })).toBe(false);
    expect(onSearchProjects).not.toHaveBeenCalled();

    expect(screen.queryByText("Commands")).toBeNull();
  });

  it("does not re-route when a second prefix is typed inside an active mode", () => {
    const onSearchProjects = vi.fn();
    render(<ActionPalette {...baseProps} onSearchProjects={onSearchProjects} />);
    fireKey(">");
    expect(screen.getByText("Commands")).toBeTruthy();

    expect(fireKey("@")).toBe(false);
    expect(fireKey("#")).toBe(false);
    expect(fireKey("/")).toBe(false);
    expect(usePaletteStore.getState().activePaletteId).toBe("action");
    expect(onSearchProjects).not.toHaveBeenCalled();
  });

  it.each([
    ["src/foo", true],
    [".env", true],
    ["~/.ssh", true],
    ["src\\foo", true],
    ["foo.bar", false],
    ["middle~tilde", false],
  ])("looksLikePath heuristic for %s", (query, shouldHint) => {
    render(<ActionPalette {...baseProps} query={query} results={[]} totalResults={0} />);
    if (shouldHint) {
      expect(screen.getByText("to search projects")).toBeTruthy();
    } else {
      expect(screen.queryByText("to search projects")).toBeNull();
    }
  });

  describe("prefix discoverability footer", () => {
    const prefixRow = () => screen.queryByLabelText("Prefix shortcuts");
    const seen = () => usePreferencesStore.getState().hasSeenActionPalettePrefixHint;

    it("renders the prefix table in the default empty-query footer", () => {
      usePaletteStore.getState().registerPromptHistoryHost();
      render(<ActionPalette {...baseProps} />);
      // One chip per prefix — labels are lowercased for mid-sentence rendering.
      expect(screen.getByText("commands")).toBeTruthy();
      expect(screen.getByText("worktrees")).toBeTruthy();
      expect(screen.getByText("panels")).toBeTruthy();
      expect(screen.getByText("prompt history")).toBeTruthy();
      expect(screen.getByText("projects")).toBeTruthy();
    });

    it("leaves prompt history out of the table while no composer hosts it", () => {
      render(<ActionPalette {...baseProps} />);
      expect(screen.getByText("projects")).toBeTruthy();
      expect(screen.queryByText("prompt history")).toBeNull();

      // A composer mounting while the palette is open brings the entry back.
      act(() => {
        usePaletteStore.getState().registerPromptHistoryHost();
      });
      expect(screen.getByText("prompt history")).toBeTruthy();
    });

    it("hides the prefix table once a query is typed", () => {
      render(
        <ActionPalette
          {...baseProps}
          query="al"
          results={[makeItem("a.action", "Alpha")]}
          totalResults={1}
        />
      );
      expect(prefixRow()).toBeNull();
    });

    it("hides the prefix table while a mode chip is active", () => {
      render(<ActionPalette {...baseProps} />);
      // Sanity: prefix row visible before any prefix is typed.
      expect(prefixRow()).toBeTruthy();
      fireKey(">");
      // Activating commands mode replaces the row with the mode-scoped hint.
      expect(prefixRow()).toBeNull();
    });

    it("keeps the row for the whole opening when a query is typed and cleared", () => {
      const { rerender } = render(<ActionPalette {...baseProps} />);
      rerender(<ActionPalette {...baseProps} query="al" />);
      expect(prefixRow()).toBeNull();
      // Typing is not what spends the hint — only closing the palette is, so
      // clearing the buffer inside the same opening brings the row back.
      rerender(<ActionPalette {...baseProps} query="" />);
      expect(prefixRow()).toBeTruthy();
      expect(seen()).toBe(false);
    });

    it("retires the row once the opening that showed it closes", () => {
      const { rerender } = render(<ActionPalette {...baseProps} />);
      expect(prefixRow()).toBeTruthy();

      rerender(<ActionPalette {...baseProps} isOpen={false} />);
      expect(seen()).toBe(true);

      rerender(<ActionPalette {...baseProps} isOpen />);
      expect(prefixRow()).toBeNull();
    });

    it("suppresses the row for a user who has already seen it", () => {
      usePreferencesStore.setState({ hasSeenActionPalettePrefixHint: true });
      render(<ActionPalette {...baseProps} />);
      expect(prefixRow()).toBeNull();
    });

    it("does not spend the hint on an opening that never showed the row", () => {
      // Opened straight into a query — the row never rendered, so closing has
      // nothing to consume and the next empty open still teaches. The closed
      // render drops the query because production `close()` resets it: the
      // palette then satisfies the row's query/mode predicate while invisible,
      // which is exactly the state that must not bank an exposure.
      const { rerender } = render(<ActionPalette {...baseProps} query="al" />);
      rerender(<ActionPalette {...baseProps} query="" isOpen={false} />);
      expect(seen()).toBe(false);
    });

    it("does not spend the hint while sitting closed between openings", () => {
      // `useKeepMounted` keeps this component mounted after its first open, so
      // it goes on rendering with an empty query and no mode — the row's own
      // conditions — long after the palette is off screen.
      usePreferencesStore.setState({ hasSeenActionPalettePrefixHint: false });
      const { rerender } = render(<ActionPalette {...baseProps} isOpen={false} />);
      rerender(<ActionPalette {...baseProps} isOpen={false} />);
      expect(seen()).toBe(false);
    });

    it("keeps the scope-exit hint but not the close convention in commands mode", () => {
      render(<ActionPalette {...baseProps} />);
      fireKey(">");
      expect(screen.getByText("to exit scope")).toBeTruthy();
      expect(screen.queryByText(/close$/)).toBeNull();
    });
  });

  describe("section header listbox separators", () => {
    const THREE_SECTIONS = [
      { id: "favorites", label: "Favorites", start: 0, count: 1 },
      { id: "recently-used", label: "Recently used", start: 1, count: 1 },
      { id: "category:worktree", label: "Worktrees", start: 2, count: 2 },
    ];
    const FOUR_ROWS = [
      makeItem("pinned.alpha", "Alpha"),
      makeItem("recent.beta", "Beta"),
      makeItem("browse.gamma", "Gamma"),
      makeItem("browse.delta", "Delta"),
    ];

    function renderSectionedBody(props: Partial<typeof baseProps> = {}) {
      render(
        <ActionPalette
          {...baseProps}
          results={FOUR_ROWS}
          totalResults={FOUR_ROWS.length}
          sections={THREE_SECTIONS}
          {...props}
        />
      );
      const renderBody = lastSearchablePaletteProps.current?.renderBody as
        | (() => React.ReactNode)
        | undefined;
      expect(typeof renderBody).toBe("function");
      return render(<>{renderBody!()}</>).container;
    }

    it("renders every section header as an aria-disabled option so AT announces them", () => {
      const container = renderSectionedBody();

      for (const { label } of THREE_SECTIONS) {
        const header = container.querySelector(`[aria-label="${label}"]`);
        expect(header?.getAttribute("role")).toBe("option");
        expect(header?.getAttribute("aria-disabled")).toBe("true");
        expect(header?.getAttribute("aria-selected")).toBe("false");
      }
    });

    it("never nests a role=group inside the listbox", () => {
      // role="group" inside role="listbox" drops its label under Chromium +
      // VoiceOver, which is why the headers masquerade as inert options.
      const container = renderSectionedBody();
      expect(container.querySelectorAll('[role="group"]').length).toBe(0);
    });

    it("keeps headers out of the navigable rows", () => {
      const container = renderSectionedBody();
      const navigable = container.querySelectorAll('[role="option"]:not([aria-disabled="true"])');
      // Arrow keys walk `results`; the three dividers must not join them.
      expect(navigable.length).toBe(FOUR_ROWS.length);
    });

    it("indexes rows against the flat result list, not each section's slice", () => {
      // The last row is selected, so the highlight must follow its global index
      // rather than its offset within the final section.
      const container = renderSectionedBody({ selectedIndex: FOUR_ROWS.length - 1 });
      const selected = container.querySelectorAll('[aria-selected="true"]');
      expect(selected.length).toBe(1);
      expect(selected[0]?.getAttribute("id")).toBe(`action-option-${FOUR_ROWS[3]!.id}`);
    });

    it("offers the hide control only on Recently used rows", () => {
      const container = renderSectionedBody();
      const hideButtons = container.querySelectorAll('[data-testid="action-palette-hide"]');
      // "Hide from Recently used" against a category row would promise an
      // eviction that rail can't perform.
      expect(hideButtons.length).toBe(1);
      // The control is presentational inside `role="option"` now, so it carries
      // no name of its own — identify it by the row it belongs to instead.
      expect(hideButtons[0]?.closest('[role="option"]')?.textContent).toContain("Beta");
    });
  });

  describe("row-control keyboard commands", () => {
    // The pin and hide controls are presentational spans inside `role="option"`,
    // so these chords are their only keyboard path. They act on whichever row
    // aria-activedescendant names, and DOM focus never leaves the input.
    const ROWS = [makeItem("a.alpha", "Alpha"), makeItem("b.beta", "Beta")];

    const SECTIONED = [
      { id: "favorites", label: "Favorites", start: 0, count: 1 },
      { id: "category:worktree", label: "Worktrees", start: 1, count: 1 },
    ];

    beforeEach(() => {
      useActionPrefsStore.setState({ pinnedActionIds: [], hiddenActionIds: [] });
      useAnnouncerStore.setState({ polite: null, assertive: null });
    });

    function renderRows(props: Partial<React.ComponentProps<typeof ActionPalette>> = {}) {
      const pinAction = vi.fn((_item: ActionPaletteItemType) => true);
      const unpinAction = vi.fn((_id: string) => {});
      const hideAction = vi.fn((_item: ActionPaletteItemType) => {});
      render(
        <ActionPalette
          {...baseProps}
          query="al"
          results={ROWS}
          totalResults={ROWS.length}
          selectedIndex={1}
          pinAction={pinAction}
          unpinAction={unpinAction}
          hideAction={hideAction}
          {...props}
        />
      );
      return { pinAction, unpinAction, hideAction };
    }

    it("pins the active row and announces it", () => {
      const { pinAction } = renderRows();

      expect(fireKey("p", { altKey: true })).toBe(true);

      expect(pinAction).toHaveBeenCalledTimes(1);
      expect(pinAction.mock.calls[0]?.[0]).toMatchObject({ id: "b.beta" });
      expect(useAnnouncerStore.getState().polite?.msg).toContain("Beta");
    });

    it("unpins when the active row is already pinned", () => {
      useActionPrefsStore.setState({ pinnedActionIds: ["b.beta"] });
      const { pinAction, unpinAction } = renderRows();

      fireKey("p", { altKey: true });

      expect(unpinAction).toHaveBeenCalledWith("b.beta");
      expect(pinAction).not.toHaveBeenCalled();
    });

    it("announces the refusal when the active row can't be pinned", () => {
      const pinAction = vi.fn((_item: ActionPaletteItemType) => false);
      renderRows({ pinAction });

      fireKey("p", { altKey: true });

      expect(pinAction).toHaveBeenCalledTimes(1);
      expect(useAnnouncerStore.getState().assertive?.msg).toMatch(/destructive/i);
    });

    it("hides the active row on the search body, where every row offers it", () => {
      const { hideAction } = renderRows();

      expect(fireKey("h", { altKey: true })).toBe(true);

      expect(hideAction).toHaveBeenCalledTimes(1);
      expect(hideAction.mock.calls[0]?.[0]).toMatchObject({ id: "b.beta" });
    });

    it("refuses to hide a browse row outside Recently used", () => {
      // The control isn't rendered there either — offering the command would
      // promise an eviction that rail can't perform.
      const { hideAction } = renderRows({ query: "", sections: SECTIONED });

      fireKey("h", { altKey: true });

      expect(hideAction).not.toHaveBeenCalled();
    });

    it("hides a Recently used row on the browse rail", () => {
      const { hideAction } = renderRows({
        query: "",
        sections: [
          { id: "favorites", label: "Favorites", start: 0, count: 1 },
          { id: "recently-used", label: "Recently used", start: 1, count: 1 },
        ],
      });

      fireKey("h", { altKey: true });

      expect(hideAction).toHaveBeenCalledTimes(1);
    });

    it("refuses to hide a pinned row", () => {
      useActionPrefsStore.setState({ pinnedActionIds: ["b.beta"] });
      const { hideAction } = renderRows();

      fireKey("h", { altKey: true });

      expect(hideAction).not.toHaveBeenCalled();
    });

    it("leaves DOM focus in the search input", () => {
      const { pinAction } = renderRows();
      const input = document.createElement("input");
      document.body.appendChild(input);
      input.focus();

      const onKeyDown = lastSearchablePaletteProps.current?.onKeyDown as (
        e: React.KeyboardEvent<HTMLInputElement>
      ) => void;
      act(() => {
        onKeyDown({
          key: "p",
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          currentTarget: input,
          preventDefault: () => {},
          get defaultPrevented() {
            return true;
          },
        } as unknown as React.KeyboardEvent<HTMLInputElement>);
      });

      expect(pinAction).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);
      input.remove();
    });

    it("claims the chord even on a row that doesn't offer the command", () => {
      // Unhandled, macOS would compose ⌥H into a dead-key symbol in the query.
      renderRows({ query: "", sections: SECTIONED });
      expect(fireKey("h", { altKey: true })).toBe(true);
    });

    it("surfaces both chords in the footer while the active row offers them", () => {
      renderRows();
      const capsOf = (label: string) =>
        Array.from(
          screen.getByText(label).parentElement!.querySelectorAll("kbd"),
          (kbd) => kbd.textContent
        );
      // jsdom reports no Mac platform: the chords are named the way Windows and
      // Linux name them, not as the ⌥ glyph.
      expect(capsOf("to pin")).toEqual(["Alt", "P"]);
      expect(capsOf("to hide")).toEqual(["Alt", "H"]);
    });

    it("drops the hide hint when the active row can't be hidden", () => {
      renderRows({ query: "", sections: SECTIONED });
      expect(screen.getByText("to pin")).toBeTruthy();
      expect(screen.queryByText("to hide")).toBeNull();
    });

    it("names the inverse once the active row is pinned", () => {
      useActionPrefsStore.setState({ pinnedActionIds: ["b.beta"] });
      renderRows();
      expect(screen.getByText("to unpin")).toBeTruthy();
    });
  });
  describe("collecting plugin command arguments", () => {
    const prompt = {
      actionTitle: "Deploy",
      fieldTitle: "Environment",
      step: 1,
      total: 2,
      kind: "enum" as const,
    };

    it("steps back on Escape instead of closing, and names the field", () => {
      const argBack = vi.fn();
      const close = vi.fn();
      render(<ActionPalette {...baseProps} argPrompt={prompt} argBack={argBack} close={close} />);

      expect(fireKey("Escape")).toBe(true);
      expect(argBack).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();

      const props = lastSearchablePaletteProps.current!;
      expect(props.label).toBe("Deploy · 1 of 2");
      expect(props.searchPlaceholder).toBe("Environment");
    });

    it("retreats on an Escape close, but a scrim click still closes the palette", () => {
      const argBack = vi.fn();
      const close = vi.fn();
      render(<ActionPalette {...baseProps} argPrompt={prompt} argBack={argBack} close={close} />);
      const onClose = lastSearchablePaletteProps.current?.onClose;
      if (typeof onClose !== "function") throw new Error("onClose not forwarded");

      onClose("escape");
      expect(argBack).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();

      onClose("backdrop");
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("keeps a typed answer through Escape, which only a search clears first", () => {
      const { rerender } = render(<ActionPalette {...baseProps} argPrompt={prompt} query="pro" />);
      expect(lastSearchablePaletteProps.current?.clearQueryOnEscape).toBe(false);

      rerender(<ActionPalette {...baseProps} query="pro" />);
      expect(lastSearchablePaletteProps.current?.clearQueryOnEscape).not.toBe(false);
    });

    it("doesn't treat prefix characters as mode routes while answering", () => {
      render(<ActionPalette {...baseProps} argPrompt={prompt} query="" />);
      expect(fireKey(">")).toBe(false);
    });
  });
});
