/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

const originalScrollIntoView = Element.prototype.scrollIntoView;
beforeAll(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
});
afterAll(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: originalScrollIntoView,
    configurable: true,
  });
});

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (children: React.ReactNode) => children };
});

vi.mock("@/lib/utils", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}));

vi.mock("@/lib/colorUtils", () => ({
  getProjectGradient: () => "linear-gradient(red, blue)",
}));

vi.mock("@/hooks/useKeybinding", () => ({
  useKeybindingDisplay: () => "⌘P",
  useEffectiveCombo: () => undefined,
}));

vi.mock("@/hooks", () => ({
  useOverlayState: () => {},
  useOverlayClaim: () => {},
}));
vi.mock("@/hooks/useOverlayState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOverlayState")>()),
  useOverlayState: () => {},
}));

vi.mock("@/store/paletteStore", () => ({
  usePaletteStore: { getState: () => ({ activePaletteId: null }) },
}));

vi.mock("@/store/uiStore", () => ({
  useUIStore: () => 0,
}));

// Faithful on one point that matters here: the real AppPaletteDialog closes the
// palette from a DOCUMENT-level Escape backstop. Reproducing that listener is what
// makes the "Escape cancels the edit without closing the palette" test meaningful —
// with a passive container mock it would pass even if the editor stopped guarding
// Escape at all.
vi.mock("@/components/ui/AppPaletteDialog", async () => {
  const { useEffect } = await vi.importActual<typeof import("react")>("react");

  const Header = ({ children }: { children: React.ReactNode }) => (
    <div data-testid="palette-header">{children}</div>
  );
  const Input = ({
    inputRef,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    inputRef?: React.Ref<HTMLInputElement>;
  }) => <input ref={inputRef} data-testid="palette-input" {...props} />;
  const Body = ({ children }: { children: React.ReactNode }) => (
    <div data-testid="palette-body">{children}</div>
  );
  const Footer = ({ children }: { children: React.ReactNode }) => (
    <div data-testid="palette-footer">{children}</div>
  );

  const Dialog = ({
    isOpen,
    children,
    ariaLabel,
    onClose,
  }: {
    isOpen: boolean;
    children: React.ReactNode;
    ariaLabel: string;
    onClose?: () => void;
  }) => {
    useEffect(() => {
      if (!isOpen) return;
      const backstop = (e: KeyboardEvent) => {
        if (e.key === "Escape") onClose?.();
      };
      document.addEventListener("keydown", backstop);
      return () => document.removeEventListener("keydown", backstop);
    }, [isOpen, onClose]);

    return isOpen ? (
      <div role="dialog" aria-modal="true" aria-label={ariaLabel}>
        {children}
      </div>
    ) : null;
  };
  Dialog.Header = Header;
  Dialog.Input = Input;
  Dialog.Body = Body;
  Dialog.Footer = Footer;
  Dialog.Divider = (props: React.HTMLAttributes<HTMLDivElement>) => <div {...props} />;
  Dialog.Empty = ({
    query,
    emptyMessage,
    noMatchMessage,
    noMatchContent,
  }: {
    query: string;
    emptyMessage?: string;
    noMatchMessage?: string;
    noMatchContent?: React.ReactNode;
  }) =>
    query.trim() ? (
      <div>
        <p>{noMatchMessage}</p>
        {noMatchContent}
      </div>
    ) : (
      <p>{emptyMessage}</p>
    );

  return {
    AppPaletteDialog: Dialog,
    PaletteNoMatchHint: () => <p>Press Esc to clear the search</p>,
    KBD_CLASS: "kbd",
    PALETTE_SURFACE_WIDTHS: {
      // Sentinel values, not the production pixels: this mock only has to satisfy
      // the real AppPalettePopover's width lookup, and copying the shipped
      // classes here would couple every future resize to six mock factories.
      anchored: "mock-anchored-width",
      command: "mock-command-width",
    },
  };
});

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

// Renders context-menu items inline as buttons so `onSelect` is reachable without
// driving Radix's pointer/focus machinery.
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => null,
  // Null rather than the button seam above: the Other band's sort options are
  // not this suite's subject, and rendering them would add buttons to a DOM
  // these specs query by role.
  ContextMenuRadioGroup: () => null,
  ContextMenuRadioItem: () => null,
}));

vi.mock("@/hooks/useModifierKeys", () => ({
  useModifierKeys: () => ({ meta: false, alt: false }),
}));

vi.mock("@/utils/timeAgo", () => ({
  formatTimeAgo: () => "1h ago",
}));

import type {
  ProjectSwitcherProjectRow,
  SearchableScratch,
} from "@/hooks/useProjectSwitcherPalette";
import { defaultScratchName } from "@shared/utils/scratchName";

const { ProjectSwitcherPalette } = await import("../ProjectSwitcherPalette");
const { usePreferencesStore } = await import("@/store/preferencesStore");

// `expandScratchSection()` writes the fold preference now (#11943), and it is
// app-global — without this, every case after the first starts explicitly
// expanded instead of exercising the empty-band default.
beforeEach(() => {
  usePreferencesStore.setState({ projectSwitcherCollapsedBands: {} });
});

function makeScratch(overrides: Partial<SearchableScratch> = {}): SearchableScratch {
  return {
    id: "scratch-1",
    name: "Scratch 2026-01-01 09:00",
    path: "/tmp/scratches/scratch-1",
    createdAt: Date.now(),
    lastOpened: Date.now(),
    isActive: false,
    activeAgentCount: 0,
    waitingAgentCount: 0,
    blockedAgentCount: 0,
    completedAgentCount: 0,
    unacknowledgedCompletedAgentCount: 0,
    snoozedAgentCount: 0,
    processCount: 0,
    ...overrides,
  };
}

function baseProps() {
  return {
    isOpen: true,
    mode: "modal" as const,
    query: "",
    results: [],
    selectedIndex: 0,
    onQueryChange: vi.fn(),
    onSelectPrevious: vi.fn(),
    onSelectNext: vi.fn(),
    onSelect: vi.fn(),
    onClose: vi.fn(),
    scratchResults: [] as SearchableScratch[],
    onCreateScratch: vi.fn(),
    onRenameScratch: vi.fn(),
    onSelectScratch: vi.fn(),
    onRequestDeleteScratch: vi.fn(),
  };
}

function renderPalette(overrides: Record<string, unknown> = {}) {
  const props = { ...baseProps(), ...overrides };
  render(<ProjectSwitcherPalette {...props} />);
  expandScratchSection();
  return props;
}

/**
 * The section auto-collapses when there are no scratches yet, hiding its contents.
 * Matched by aria-controls: the header's accessible name absorbs the count badge.
 */
/** The palette's own query field — every input that is not a scratch editor. */
function paletteInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>("input:not([data-scratch-name-input])");
  if (!input) throw new Error("palette input not rendered");
  return input;
}

function expandScratchSection() {
  const header = document.querySelector('[aria-controls="scratch-section-list"]');
  if (header instanceof HTMLElement && header.getAttribute("aria-expanded") === "false") {
    fireEvent.click(header);
  }
}

describe("scratch create naming", () => {
  it("swaps the create button for a focused, fully-selected input", () => {
    renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId<HTMLInputElement>("scratch-create-input");
    expect(screen.queryByTestId("scratch-create-button")).toBeNull();
    expect(document.activeElement).toBe(input);
    // Fully selected, so typing replaces the prefill outright.
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
  });

  it("prefills the name main would otherwise assign", () => {
    // Frozen: computing the expected value from a second `new Date()` would flake
    // whenever the click straddled a minute boundary.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 17, 8, 5));
    try {
      renderPalette();
      fireEvent.click(screen.getByTestId("scratch-create-button"));

      const input = screen.getByTestId<HTMLInputElement>("scratch-create-input");
      expect(input.value).toBe(defaultScratchName(new Date()));
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates with the typed name on Enter", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId("scratch-create-input");
    fireEvent.change(input, { target: { value: "Retry queue spike" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(props.onCreateScratch).toHaveBeenCalledWith("Retry queue spike");
  });

  it("forwards the untouched prefill when the user just hits Enter", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId<HTMLInputElement>("scratch-create-input");
    const prefill = input.value;
    fireEvent.keyDown(input, { key: "Enter" });

    expect(props.onCreateScratch).toHaveBeenCalledWith(prefill);
  });

  it("still creates when the name is cleared — main owns the empty-name fallback", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId("scratch-create-input");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(props.onCreateScratch).toHaveBeenCalledTimes(1);
    expect(props.onCreateScratch).toHaveBeenCalledWith("   ");
  });

  it("cancels on Escape without creating, and restores the create button", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId("scratch-create-input");
    fireEvent.change(input, { target: { value: "Abandoned" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(props.onCreateScratch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("scratch-create-input")).toBeNull();
    expect(screen.getByTestId("scratch-create-button")).toBeTruthy();
  });

  it("does not close the palette when Escape cancels the edit", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    fireEvent.keyDown(screen.getByTestId("scratch-create-input"), { key: "Escape" });

    // The palette's own Escape backstop must not see this keystroke.
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("keeps the draft on blur: neither creates something clicked away from nor drops it", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId<HTMLInputElement>("scratch-create-input");
    fireEvent.change(input, { target: { value: "Half typed" } });
    fireEvent.blur(input);

    expect(props.onCreateScratch).not.toHaveBeenCalled();
    expect(screen.getByTestId<HTMLInputElement>("scratch-create-input").value).toBe("Half typed");
  });

  it("hands focus back to the palette's input after Enter", async () => {
    renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    fireEvent.keyDown(screen.getByTestId("scratch-create-input"), { key: "Enter" });

    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(paletteInput());
  });

  it("ignores Enter while an IME composition is active", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId("scratch-create-input");
    fireEvent.change(input, { target: { value: "にほんご" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(props.onCreateScratch).not.toHaveBeenCalled();
  });

  it("leaves project navigation alone while the editor owns focus", () => {
    const props = renderPalette();
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    const input = screen.getByTestId("scratch-create-input");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });

    expect(props.onSelectNext).not.toHaveBeenCalled();
    expect(props.onSelectPrevious).not.toHaveBeenCalled();
  });
});

describe("scratch rename", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("replaces only the targeted row with an editor", () => {
    const scratches = [
      makeScratch({ id: "a", name: "Alpha" }),
      makeScratch({ id: "b", name: "Beta" }),
    ];
    renderPalette({ scratchResults: scratches });

    const renameButtons = screen.getAllByText("Rename scratch");
    act(() => {
      fireEvent.click(renameButtons[0]!);
    });

    const inputs = screen.getAllByTestId<HTMLInputElement>("scratch-rename-input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.value).toBe("Alpha");
    // The untouched row keeps rendering normally.
    expect(screen.getByText("Beta")).toBeTruthy();
  });

  it("renames with the trimmed value on Enter", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    const input = screen.getByTestId("scratch-rename-input");
    fireEvent.change(input, { target: { value: "  Renamed  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(props.onRenameScratch).toHaveBeenCalledWith("a", "Renamed");
  });

  it("does not hit IPC when the name is unchanged", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    fireEvent.keyDown(screen.getByTestId("scratch-rename-input"), { key: "Enter" });

    expect(props.onRenameScratch).not.toHaveBeenCalled();
  });

  it("does not hit IPC when the name is cleared", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    const input = screen.getByTestId("scratch-rename-input");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(props.onRenameScratch).not.toHaveBeenCalled();
  });

  it("commits the typed name on blur, like every inline rename", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    const input = screen.getByTestId("scratch-rename-input");
    fireEvent.change(input, { target: { value: "Kept on blur" } });
    fireEvent.blur(input);

    expect(props.onRenameScratch).toHaveBeenCalledWith("a", "Kept on blur");
    expect(screen.queryByTestId("scratch-rename-input")).toBeNull();
  });

  it("ignores Enter while an IME composition is active", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    const input = screen.getByTestId("scratch-rename-input");
    fireEvent.change(input, { target: { value: "にほんご" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(props.onRenameScratch).not.toHaveBeenCalled();
    expect(screen.getByTestId("scratch-rename-input")).toBeTruthy();
  });

  it("hands focus back to the palette's input after Escape", async () => {
    renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });
    fireEvent.keyDown(screen.getByTestId("scratch-rename-input"), { key: "Escape" });

    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(paletteInput());
  });

  it("reverts on Escape and restores the row", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    const input = screen.getByTestId("scratch-rename-input");
    fireEvent.change(input, { target: { value: "Discarded" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(props.onRenameScratch).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Alpha")).toBeTruthy();
  });

  it("selecting a row is not triggered by opening its rename editor", () => {
    const props = renderPalette({ scratchResults: [makeScratch({ id: "a", name: "Alpha" })] });
    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    expect(props.onSelectScratch).not.toHaveBeenCalled();
  });

  it("offers no rename affordance when the host wires no handler", () => {
    renderPalette({
      scratchResults: [makeScratch({ id: "a", name: "Alpha" })],
      onRenameScratch: undefined,
    });

    expect(screen.queryByText("Rename scratch")).toBeNull();
  });

  it("drops the editor when the scratch being renamed is deleted underneath it", () => {
    const scratches = [
      makeScratch({ id: "a", name: "Alpha" }),
      makeScratch({ id: "b", name: "Beta" }),
    ];
    const props = { ...baseProps(), scratchResults: scratches };
    const { rerender } = render(<ProjectSwitcherPalette {...props} />);
    expandScratchSection();

    act(() => {
      fireEvent.click(screen.getAllByText("Rename scratch")[0]!);
    });
    expect(screen.getByTestId("scratch-rename-input")).toBeTruthy();

    // A scratch:removed push drops the row out from under the open editor.
    rerender(<ProjectSwitcherPalette {...props} scratchResults={[scratches[1]!]} />);

    expect(screen.queryByTestId("scratch-rename-input")).toBeNull();
    expect(props.onRenameScratch).not.toHaveBeenCalled();
  });

  it("keeps an untouched editor from undoing a rename that landed by push", () => {
    const scratch = makeScratch({ id: "a", name: "Original" });
    const props = { ...baseProps(), scratchResults: [scratch] };
    const { rerender } = render(<ProjectSwitcherPalette {...props} />);
    expandScratchSection();

    act(() => {
      fireEvent.click(screen.getByText("Rename scratch"));
    });

    // Another window renames it while this editor sits open and untouched.
    rerender(
      <ProjectSwitcherPalette
        {...props}
        scratchResults={[{ ...scratch, name: "Renamed elsewhere" }]}
      />
    );
    fireEvent.keyDown(screen.getByTestId("scratch-rename-input"), { key: "Enter" });

    // Committing the stale value would resurrect "Original".
    expect(props.onRenameScratch).not.toHaveBeenCalled();
  });
});

describe("opening the create field keeps the list where it was (#18420)", () => {
  // The pointer-claim heuristic is module state: a pointermove in one case
  // would otherwise carry into the next.
  beforeEach(() => {
    fireEvent.keyDown(window, { key: "Shift" });
  });

  function makeProject(index: number): ProjectSwitcherProjectRow {
    return {
      kind: "project",
      id: `p${index}`,
      name: `Project ${index}`,
      path: `/tmp/p${index}`,
      emoji: "🚀",
      lastOpened: 0,
      status: "closed",
      isActive: false,
      isBackground: false,
      isMissing: false,
      isPinned: false,
      frecencyScore: 3.0,
      processCount: 0,
      activeAgentCount: 0,
      waitingAgentCount: 0,
      blockedAgentCount: 0,
      completedAgentCount: 0,
      unacknowledgedCompletedAgentCount: 0,
      snoozedAgentCount: 0,
      section: "other",
      displayPath: `p${index}`,
    };
  }

  // The hook's selection sits on the first project, at the top of a list long
  // enough to scroll: revealing it is the jump.
  function renderLongList() {
    return renderPalette({
      results: Array.from({ length: 12 }, (_, index) => makeProject(index)),
      selectedIndex: 0,
      scratchResults: [makeScratch()],
    });
  }

  const scrollIntoView = () => vi.mocked(Element.prototype.scrollIntoView);

  /** Everything revealed since the last reset, as ids, testids or tag names. */
  function revealed(): string[] {
    return scrollIntoView()
      .mock.contexts.filter((context): context is Element => context instanceof Element)
      .map((element) => element.id || element.getAttribute("data-testid") || element.tagName);
  }

  function expectOnlyTheCreateSlotRevealed() {
    for (const target of revealed()) {
      expect(["scratch-create-option", "scratch-create-input"]).toContain(target);
    }
  }

  /** `reach` puts the cursor in place; `activate` opens the field. */
  function openAndCancel(activate: () => void, reach: () => void = () => {}) {
    renderLongList();
    reach();
    scrollIntoView().mockClear();

    activate();
    const input = screen.getByTestId("scratch-create-input");
    expect(document.activeElement).toBe(input);
    // The field is brought to its nearest edge, and nothing else is revealed.
    expect(revealed()).toContain("scratch-create-input");
    expectOnlyTheCreateSlotRevealed();

    scrollIntoView().mockClear();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByTestId("scratch-create-button")).toBeTruthy();
    // The cursor comes back to the row, which stands where the field did.
    expect(revealed()).toContain("scratch-create-option");
    expectOnlyTheCreateSlotRevealed();
  }

  it("by a click with no move before it", () => {
    openAndCancel(() => fireEvent.click(screen.getByTestId("scratch-create-button")));
  });

  it("by hovering the row and then clicking it", () => {
    openAndCancel(
      () => fireEvent.click(screen.getByTestId("scratch-create-button")),
      () => fireEvent.pointerMove(screen.getByTestId("scratch-create-button"))
    );
  });

  it("by the keyboard, from the last stop", () => {
    openAndCancel(
      () => fireEvent.keyDown(paletteInput(), { key: "Enter" }),
      () => {
        paletteInput().focus();
        fireEvent.keyDown(paletteInput(), { key: "End" });
        expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-create-option");
      }
    );
  });

  it.each([
    [
      "a hover",
      () => fireEvent.pointerMove(screen.getByTestId("scratch-create-button")),
      "scratch-create-option",
    ],
    ["no move", () => {}, "project-option-p0"],
  ])("after %s, holds the cursor off the list while the field is open", (_, reach, before) => {
    renderLongList();
    reach();
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe(before);
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    // Nothing stands in for the row while its field is open.
    expect(paletteInput().getAttribute("aria-activedescendant")).toBeNull();

    fireEvent.keyDown(screen.getByTestId("scratch-create-input"), { key: "Escape" });
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-create-option");
  });

  it("puts the cursor back on the create row when the create callback keeps the palette mounted", async () => {
    const props = renderLongList();
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    scrollIntoView().mockClear();
    const focus = vi.spyOn(paletteInput(), "focus");

    fireEvent.keyDown(screen.getByTestId("scratch-create-input"), { key: "Enter" });

    expect(props.onCreateScratch).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-create-option");
    expect(revealed()).toContain("scratch-create-option");
    expectOnlyTheCreateSlotRevealed();

    // Focus goes back to the search box without a scroll of its own.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("keeps the automatic pick from taking the row's place while the field is open", () => {
    // No projects: the automatic pick lands on the first scratch.
    renderPalette({ scratchResults: [makeScratch()] });
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-option-scratch-1");
    fireEvent.pointerMove(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    expect(paletteInput().getAttribute("aria-activedescendant")).toBeNull();

    fireEvent.keyDown(screen.getByTestId("scratch-create-input"), { key: "Escape" });
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-create-option");
  });

  it("folding the band while the field is open leaves the cursor on its header", () => {
    renderLongList();
    fireEvent.pointerMove(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    fireEvent.click(screen.getByTestId("scratch-band-toggle"));

    expect(screen.queryByTestId("scratch-create-input")).toBeNull();
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("band-option-scratch");
  });

  it("leaves focus where the user moved it when a fold closes the field", async () => {
    renderLongList();
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    // The draft survives the blur; focus is on another control entirely.
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    try {
      elsewhere.focus();

      fireEvent.click(screen.getByTestId("scratch-band-toggle"));
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

      expect(screen.queryByTestId("scratch-create-input")).toBeNull();
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it("closes the field on a fold, so unfolding an empty band doesn't jump the list", async () => {
    renderPalette({
      results: Array.from({ length: 12 }, (_, index) => makeProject(index)),
    });
    const foldedHeader = () => {
      const header = document.getElementById("band-option-scratch");
      if (!header) throw new Error("folded scratch header not rendered");
      return header;
    };
    // An empty band starts folded beside projects.
    fireEvent.click(foldedHeader());
    fireEvent.pointerMove(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-band-toggle"));
    // The field took focus with it; the palette's input gets it back.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(paletteInput());
    scrollIntoView().mockClear();

    fireEvent.click(foldedHeader());

    expect(screen.queryByTestId("scratch-create-input")).toBeNull();
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-create-option");
    expect(revealed()).not.toContain("project-option-p0");
  });

  it("holds the list still when a blank query is typed while the field is open", () => {
    const props = {
      ...baseProps(),
      results: Array.from({ length: 12 }, (_, index) => makeProject(index)),
      scratchResults: [makeScratch()],
    };
    const { rerender } = render(<ProjectSwitcherPalette {...props} />);
    expandScratchSection();
    fireEvent.pointerMove(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    scrollIntoView().mockClear();

    // A space doesn't rank, so the browse list and the open field both stay.
    rerender(<ProjectSwitcherPalette {...props} query=" " />);

    expect(screen.getByTestId("scratch-create-input")).toBeTruthy();
    expect(revealed()).toEqual([]);
    expect(paletteInput().getAttribute("aria-activedescendant")).toBeNull();

    // Cleared again and cancelled, the cursor comes back to the row.
    rerender(<ProjectSwitcherPalette {...props} query="" />);
    fireEvent.keyDown(screen.getByTestId("scratch-create-input"), { key: "Escape" });
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("scratch-create-option");
  });

  it("lets the cursor go once a query takes the list over", () => {
    const props = {
      ...baseProps(),
      results: Array.from({ length: 12 }, (_, index) => makeProject(index)),
      scratchResults: [makeScratch()],
    };
    const { rerender } = render(<ProjectSwitcherPalette {...props} />);
    expandScratchSection();
    fireEvent.pointerMove(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-create-button"));

    rerender(<ProjectSwitcherPalette {...props} query="proj" />);
    expect(screen.queryByTestId("scratch-create-input")).toBeNull();
    expect(paletteInput().getAttribute("aria-activedescendant")).toBe("project-option-p0");

    // Back to browse, the claim from before the search doesn't pull the cursor
    // down to the create row.
    rerender(<ProjectSwitcherPalette {...props} query="" />);
    expect(paletteInput().getAttribute("aria-activedescendant")).not.toBe("scratch-create-option");
  });

  it("swallows the palette shortcut's step while the field is open", () => {
    const props = {
      ...baseProps(),
      results: Array.from({ length: 12 }, (_, index) => makeProject(index)),
      scratchResults: [makeScratch()],
      cycleRequest: 0,
    };
    const { rerender } = render(<ProjectSwitcherPalette {...props} />);
    expandScratchSection();
    fireEvent.pointerMove(screen.getByTestId("scratch-create-button"));
    fireEvent.click(screen.getByTestId("scratch-create-button"));
    scrollIntoView().mockClear();

    rerender(<ProjectSwitcherPalette {...props} cycleRequest={1} />);

    expect(revealed()).toEqual([]);
    expect(paletteInput().getAttribute("aria-activedescendant")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("scratch-create-input"));
  });
});
