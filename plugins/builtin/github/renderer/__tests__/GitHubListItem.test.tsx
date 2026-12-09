/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { whenPluginUiReady } from "@daintreehq/plugin-ui";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { GitHubListItem } from "../components/GitHubListItem";
import {
  GitHubResourceRowsSkeleton,
  RAIL_SLOT,
  RESOURCE_ITEM_HEIGHT_PX,
  RESOURCE_RAIL,
  RESOURCE_RAIL_ORDER,
  RESOURCE_RAIL_SLOT,
  RESOURCE_ROW_STATE_MARK,
  RESOURCE_STATE_BONE,
} from "../components/GitHubDropdownSkeletons";
import type { Issue, PR } from "@shared/types/forge";
import type { Worktree } from "@shared/types/worktree";
import { actionService } from "@/services/ActionService";
import { UI_ACTION_SUCCESS_DWELL_MS } from "@/lib/animationUtils";

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (children: ReactNode) => children };
});

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn() },
}));

const { writeMainClipboardMock } = vi.hoisted(() => ({ writeMainClipboardMock: vi.fn() }));

vi.mock("@/lib/mainClipboard", () => ({
  writeMainClipboard: (text: string) => writeMainClipboardMock(text),
}));

vi.mock("@/utils/timeAgo", () => ({
  formatTimeAgo: (date: number | string) => `time:${date}`,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// The row's tooltips come through the plugin kit, whose body sits inside a
// style-scope wrapper. Rendered inline like the host stub above: trigger, then
// the tooltip's own text, with no element of its own to join the rail.
vi.mock("@daintreehq/plugin-ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@daintreehq/plugin-ui")>();
  return {
    ...actual,
    Tooltip: ({ children, content }: { children: ReactNode; content: ReactNode }) => (
      <>
        {children}
        {content}
      </>
    ),
  };
});

const baseIssue: Issue = {
  number: 42,
  title: "Fix the thing",
  body: "",
  url: "https://github.com/test/repo/issues/42",
  state: "open",
  rawState: "OPEN",
  updatedAt: 1001,
  createdAt: 1000,
  author: { login: "testuser", avatarUrl: "", rawData: null },
  assignees: [],
  labels: [],
  commentCount: 3,
  rawData: null,
};

const basePR: PR = {
  number: 99,
  title: "Add new feature",
  body: "",
  url: "https://github.com/test/repo/pull/99",
  state: "open",
  rawState: "OPEN",
  isDraft: false,
  merged: false,
  updatedAt: 1002,
  createdAt: 1000,
  author: { login: "prauthor", avatarUrl: "", rawData: null },
  baseRef: "main",
  headRef: "feature/new-thing",
  rawData: null,
};

const makeWorktree = (overrides: Partial<Worktree>): Worktree => ({
  id: "wt-42",
  path: "/tmp/wt-42",
  name: "issue-42-fix",
  isCurrent: false,
  ...overrides,
});

beforeAll(() => whenPluginUiReady(), 30_000);

beforeEach(() => {
  // The dispatch mock lives in a module factory, so `restoreAllMocks` never
  // touches it and its calls pile up across the file. Without this, whether a
  // "does not open the forge" assertion holds depends on the tests above it.
  vi.mocked(actionService.dispatch).mockClear();
  vi.useFakeTimers();
  writeMainClipboardMock.mockReset().mockResolvedValue(undefined);
  // A renderer write would be the wrong path; anything reaching it fails loudly.
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn().mockRejectedValue(new Error("renderer clipboard used")) },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GitHubListItem", () => {
  it("styles the title with current tokens and keeps its tooltip for truncation only", () => {
    render(<GitHubListItem item={baseIssue} type="issue" onCreateWorktree={vi.fn()} />);
    const title = screen.getByRole("button", { name: "Fix the thing" });
    expect(title.className).toContain("text-text-primary");
    expect(title.className).toContain("rounded-[var(--radius-sm)]");
    expect(title.className).not.toContain("text-foreground");
    expect(title.className).not.toMatch(/\brounded-sm\b/);
    // A title that fits in full has nothing more to say: no duplicate tooltip
    // copy beside it, and no extra tab stop on the button.
    expect(screen.getAllByText("Fix the thing")).toHaveLength(1);
    expect(title.getAttribute("tabindex")).toBe("-1");
  });

  it("reveals the title in a tooltip only while it is clipped, including after a rename", () => {
    // Width follows the text, against a fixed box: a refresh can swap in a
    // longer title that clips.
    const scroll = vi
      .spyOn(HTMLElement.prototype, "scrollWidth", "get")
      .mockImplementation(function (this: HTMLElement) {
        return (this.textContent ?? "").length * 10;
      });
    const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
    try {
      const { rerender } = render(
        <GitHubListItem item={baseIssue} type="issue" onCreateWorktree={vi.fn()} />
      );
      expect(screen.getAllByText("Fix the thing")).toHaveLength(1);

      const longTitle = "Fix the thing that clips once a refresh renames it";
      rerender(
        <GitHubListItem
          item={{ ...baseIssue, title: longTitle }}
          type="issue"
          onCreateWorktree={vi.fn()}
        />
      );
      expect(screen.getAllByText(longTitle).length).toBeGreaterThan(1);
    } finally {
      scroll.mockRestore();
      client.mockRestore();
    }
  });

  it("opens the forge from the title, leaving the row to the worktree", () => {
    // The title is the resource's name, so it goes to where the resource
    // lives. Creating a worktree off a click on the text was the complaint.
    const onCreateWorktree = vi.fn();
    render(<GitHubListItem item={baseIssue} type="issue" onCreateWorktree={onCreateWorktree} />);
    fireEvent.click(screen.getByRole("button", { name: "Fix the thing" }));
    expect(onCreateWorktree).not.toHaveBeenCalled();
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://github.com/test/repo/issues/42" },
      { source: "user" }
    );
  });

  it("opens the forge from the title even when the resource has a worktree", () => {
    // The title is not a second way to reach the row's action, so having
    // somewhere local to go must not change where the name points.
    const onSwitchToWorktree = vi.fn();
    render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42 })}
        onSwitchToWorktree={onSwitchToWorktree}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Fix the thing" }));
    expect(onSwitchToWorktree).not.toHaveBeenCalled();
    expect(actionService.dispatch).toHaveBeenCalledTimes(1);
  });

  it("opens a closed resource's forge exactly once from the title", () => {
    // Title and row both resolve to "open" here, so a title click that failed
    // to stop propagating would hand off to the browser twice.
    render(<GitHubListItem item={{ ...baseIssue, state: "closed" }} type="issue" />);
    fireEvent.click(screen.getByRole("button", { name: "Fix the thing" }));
    expect(actionService.dispatch).toHaveBeenCalledTimes(1);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://github.com/test/repo/issues/42" },
      { source: "user" }
    );
  });

  it("runs the row's action when the row is clicked beside the title", () => {
    const onCreateWorktree = vi.fn();
    const { container } = render(
      <GitHubListItem item={baseIssue} type="issue" onCreateWorktree={onCreateWorktree} />
    );
    fireEvent.click(container.querySelector("[role='row']")!);
    expect(onCreateWorktree).toHaveBeenCalledWith(baseIssue);
    expect(actionService.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["meta", { metaKey: true }],
    ["ctrl", { ctrlKey: true }],
  ])("does not spend a %s click on the forge", (_name, modifier) => {
    // The title already reaches the forge by pointer. A whole-row modifier
    // click would have to sit ahead of selection to stay consistent, turning
    // a stray Cmd during a multi-select into a browser launch.
    const onCreateWorktree = vi.fn();
    const { container } = render(
      <GitHubListItem item={baseIssue} type="issue" onCreateWorktree={onCreateWorktree} />
    );
    fireEvent.click(container.querySelector("[role='row']")!, modifier);
    expect(actionService.dispatch).not.toHaveBeenCalled();
    expect(onCreateWorktree).toHaveBeenCalledWith(baseIssue);
  });

  it("clicking linked PR dispatches system.openExternal with PR URL", () => {
    const issueWithPR: Issue = {
      ...baseIssue,
      linkedPR: { number: 55, state: "open", url: "https://github.com/test/repo/pull/55" },
    };
    render(<GitHubListItem item={issueWithPR} type="issue" />);
    fireEvent.click(screen.getByRole("button", { name: /Open linked pull request #55/ }));
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://github.com/test/repo/pull/55" },
      { source: "user" }
    );
  });

  it("renders author and time in metadata row", () => {
    render(<GitHubListItem item={baseIssue} type="issue" />);
    // Once as the row text, once as its tooltip (rendered inline by the mock).
    expect(screen.getAllByText("testuser").length).toBeGreaterThan(0);
    expect(screen.getByText("time:1001")).toBeTruthy();
  });

  it("keeps each metadata item's separator inside it, so a dropped item takes its dot", () => {
    const pr: PR = { ...basePR, commentCount: 3, reviewDecision: "APPROVED" };
    const { container } = render(<GitHubListItem item={pr} type="pr" />);
    const meta = container.querySelector("[data-forge-row-meta]")!;
    const items = [...meta.children];
    expect(items.length).toBeGreaterThanOrEqual(4);
    for (const item of items) expect(item.textContent?.trimStart().startsWith("·")).toBe(true);
    // The copy-number control sits outside the clipped line, keeping its hit area whole.
    expect(meta.querySelector('[aria-label^="Copy number"]')).toBeNull();
  });

  it("renders branch name for PRs", () => {
    render(<GitHubListItem item={basePR} type="pr" />);
    expect(screen.getByText("feature/new-thing")).toBeTruthy();
  });

  it("renders labels for issues", () => {
    const issueWithLabels: Issue = {
      ...baseIssue,
      labels: [
        { name: "bug", color: "d73a4a" },
        { name: "enhancement", color: "a2eeef" },
      ],
    };
    const { container } = render(<GitHubListItem item={issueWithLabels} type="issue" />);
    // One label rendered whole plus a count — clipping the second to
    // "enhanceme…" read as broken data, and anything past it used to vanish
    // with nothing to say so.
    expect(screen.getByText("bug")).toBeTruthy();
    expect(screen.getByText("+1")).toBeTruthy();
    // Every label is still reachable, in the tooltip (flattened by the mock).
    expect(container.textContent).toContain("bug, enhancement");
  });

  it("clicking #number copies to clipboard", async () => {
    render(<GitHubListItem item={baseIssue} type="issue" />);
    const copyButton = screen.getByLabelText("Copy number 42");

    await act(async () => {
      fireEvent.click(copyButton);
    });

    // Through the main process: the renderer clipboard refuses whenever the
    // document lacks focus.
    expect(writeMainClipboardMock).toHaveBeenCalledWith("#42");
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(copyButton.querySelector("svg.lucide-check")).not.toBeNull();
  });

  it("shows no tick when the clipboard refuses the write", async () => {
    writeMainClipboardMock.mockRejectedValueOnce(new Error("denied"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<GitHubListItem item={baseIssue} type="issue" />);
    const copyButton = screen.getByLabelText("Copy number 42");

    await act(async () => {
      fireEvent.click(copyButton);
    });

    expect(copyButton.querySelector("svg.lucide-check")).toBeNull();
    expect(copyButton.textContent).toBe("#42");
    expect(warn).toHaveBeenCalled();
  });

  it("clears an earlier tick when a later copy is refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<GitHubListItem item={baseIssue} type="issue" />);
    const copyButton = screen.getByLabelText("Copy number 42");

    await act(async () => {
      fireEvent.click(copyButton);
    });
    expect(copyButton.querySelector("svg.lucide-check")).not.toBeNull();

    writeMainClipboardMock.mockRejectedValueOnce(new Error("denied"));
    await act(async () => {
      fireEvent.click(copyButton);
    });

    // The tick would otherwise claim the refused copy succeeded.
    expect(copyButton.querySelector("svg.lucide-check")).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it("does not carry a copy tick onto a different item handed to the same row", async () => {
    const { rerender } = render(<GitHubListItem item={baseIssue} type="issue" />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Copy number 42"));
    });
    expect(
      screen.getByLabelText("Copy number 42").querySelector("svg.lucide-check")
    ).not.toBeNull();

    // Same component instance, new item, still inside the dwell window.
    rerender(<GitHubListItem item={{ ...baseIssue, number: 43 }} type="issue" />);
    const reused = screen.getByLabelText("Copy number 43");
    expect(reused.querySelector("svg.lucide-check")).toBeNull();
    expect(reused.textContent).toBe("#43");

    // And it copies its own number, not the one it was first handed.
    await act(async () => {
      fireEvent.click(reused);
    });
    expect(writeMainClipboardMock).toHaveBeenLastCalledWith("#43");
    expect(reused.querySelector("svg.lucide-check")).not.toBeNull();
  });

  it("does not show a tick for a copy that lands after the row moved to another item", async () => {
    let finishWrite: () => void = () => {};
    writeMainClipboardMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishWrite = resolve))
    );
    const { rerender } = render(<GitHubListItem item={baseIssue} type="issue" />);

    act(() => {
      fireEvent.click(screen.getByLabelText("Copy number 42"));
    });
    rerender(<GitHubListItem item={{ ...baseIssue, number: 43 }} type="issue" />);

    // #42's write lands now, after the reset for #43 has already run.
    await act(async () => {
      finishWrite();
    });

    expect(screen.getByLabelText("Copy number 43").querySelector("svg.lucide-check")).toBeNull();
  });

  it("shows check icon after copy then reverts after timeout", async () => {
    render(<GitHubListItem item={baseIssue} type="issue" />);
    const copyButton = screen.getByLabelText("Copy number 42");

    await act(async () => {
      fireEvent.click(copyButton);
    });

    // Check icon should be visible (a neutral check replaces the # sigil)
    const checkIcon = copyButton.querySelector("svg.lucide-check");
    expect(checkIcon).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(UI_ACTION_SUCCESS_DWELL_MS);
    });

    // Check icon should be gone
    const checkIconAfter = copyButton.querySelector("svg.lucide-check");
    expect(checkIconAfter).toBeNull();
  });

  it("does not bring a copy tick back when the row returns to the item it copied", async () => {
    const { rerender } = render(<GitHubListItem item={baseIssue} type="issue" />);

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Copy number 42"));
    });
    expect(
      screen.getByLabelText("Copy number 42").querySelector("svg.lucide-check")
    ).not.toBeNull();

    rerender(<GitHubListItem item={{ ...baseIssue, number: 43 }} type="issue" />);
    rerender(<GitHubListItem item={baseIssue} type="issue" />);

    // Still inside the dwell window: the tick belonged to a copy the row has
    // since moved off, not to what it shows now.
    expect(screen.getByLabelText("Copy number 42").querySelector("svg.lucide-check")).toBeNull();
  });

  it("resets copy state on Activity hide/reveal so checkmark does not persist across reopen", async () => {
    function Harness({ mode }: { mode: "visible" | "hidden" }) {
      return (
        <Activity mode={mode}>
          <GitHubListItem item={baseIssue} type="issue" />
        </Activity>
      );
    }

    const { rerender } = render(<Harness mode="visible" />);
    const copyButton = screen.getByLabelText("Copy number 42");

    await act(async () => {
      fireEvent.click(copyButton);
    });

    const checkIcon = copyButton.querySelector("svg.lucide-check");
    expect(checkIcon).not.toBeNull();

    rerender(<Harness mode="hidden" />);
    rerender(<Harness mode="visible" />);

    const copyButtonAfter = screen.getByLabelText("Copy number 42");
    const checkIconAfter = copyButtonAfter.querySelector("svg.lucide-check");
    expect(checkIconAfter).toBeNull();
  });

  it("names the row actions trigger per item so two rows never share a label", () => {
    render(<GitHubListItem item={baseIssue} type="issue" />);
    expect(screen.getByLabelText("Actions for #42")).toBeTruthy();
  });

  it("keeps the row actions trigger in the DOM and rendered whether or not the row is active", () => {
    // It used to be `opacity-0` until hover, which made it findable only by
    // people who already knew it was there.
    const { unmount } = render(<GitHubListItem item={baseIssue} type="issue" isActive={false} />);
    const resting = screen.getByLabelText("Actions for #42");
    expect(resting.className).not.toContain("opacity-0");
    unmount();

    render(<GitHubListItem item={baseIssue} type="issue" isActive />);
    expect(screen.getByLabelText("Actions for #42")).toBeTruthy();
  });

  it("renders CI status check icon for successful PRs", () => {
    const prWithCI: PR = { ...basePR, ciStatus: "success" };
    render(<GitHubListItem item={prWithCI} type="pr" />);
    const indicator = screen.getByLabelText("All checks passed");
    expect(indicator.querySelector("svg")).not.toBeNull();
    expect(indicator.querySelector(".text-status-success")).not.toBeNull();
    expect(indicator.querySelector(".rounded-full")).toBeNull();
  });

  it("renders CI status X icon for failing PRs", () => {
    const prWithCI: PR = { ...basePR, ciStatus: "failure" };
    render(<GitHubListItem item={prWithCI} type="pr" />);
    const indicator = screen.getByLabelText("Checks failing");
    expect(indicator.querySelector("svg")).not.toBeNull();
    expect(indicator.querySelector(".text-status-error")).not.toBeNull();
    expect(indicator.querySelector(".rounded-full")).toBeNull();
  });

  it("renders no CI indicator for a neutral roll-up", () => {
    const prWithCI: PR = { ...basePR, ciStatus: "neutral" };
    render(<GitHubListItem item={prWithCI} type="pr" />);
    expect(screen.queryByLabelText("All checks passed")).toBeNull();
    expect(screen.queryByLabelText("Checks failing")).toBeNull();
    expect(screen.queryByLabelText("Checks pending")).toBeNull();
  });

  it("renders CI status dot for pending PRs", () => {
    const prWithCI: PR = { ...basePR, ciStatus: "pending" };
    render(<GitHubListItem item={prWithCI} type="pr" />);
    const indicator = screen.getByLabelText("Checks pending");
    expect(indicator.querySelector("svg")).toBeNull();
    const dot = indicator.querySelector(".bg-status-warning");
    expect(dot).not.toBeNull();
    // The disc is a background, which forced colors strips to nothing; the
    // shared hook src/index.css repaints is the only thing keeping this row
    // marked at all for those users.
    expect(dot?.classList.contains("status-mark")).toBe(true);
  });

  it("renders no CI indicator for an unknown roll-up", () => {
    const prWithCI: PR = { ...basePR, ciStatus: "unknown" };
    render(<GitHubListItem item={prWithCI} type="pr" />);
    expect(screen.queryByLabelText("All checks passed")).toBeNull();
    expect(screen.queryByLabelText("Checks failing")).toBeNull();
    expect(screen.queryByLabelText("Checks pending")).toBeNull();
  });

  // GitHub doesn't run `pull_request` CI while the head conflicts, so a
  // conflicted PR has no roll-up and its slot used to fall blank (#13070).
  it("shows the conflict glyph in the CI slot when the forge reports conflicts", () => {
    const pr: PR = { ...basePR, mergeState: "conflicts" };
    const { container } = render(<GitHubListItem item={pr} type="pr" />);
    const indicator = screen.getByLabelText(/^Merge conflicts with the base branch/);
    expect(indicator.getAttribute("data-rail-slot")).toBe("ci");
    expect(indicator.textContent).toBe("");
    expect(indicator.querySelector("svg.lucide-git-merge-conflict")).not.toBeNull();
    expect(indicator.querySelector(".text-status-warning")).not.toBeNull();
    expect(container.querySelectorAll('[data-rail-slot="ci"]')).toHaveLength(1);
  });

  it("lets a reported conflict take the slot over a stale roll-up", () => {
    const pr: PR = { ...basePR, ciStatus: "failure", mergeState: "conflicts" };
    render(<GitHubListItem item={pr} type="pr" />);
    expect(screen.getByLabelText(/^Merge conflicts with the base branch/)).toBeTruthy();
    expect(screen.queryByLabelText("Checks failing")).toBeNull();
  });

  it("drops the conflict glyph once the PR is no longer open", () => {
    const pr: PR = { ...basePR, state: "closed", mergeState: "conflicts" };
    const { container } = render(<GitHubListItem item={pr} type="pr" />);
    expect(container.querySelector('[data-rail-slot="ci"]')).toBeNull();
  });

  it("separates the keyboard cursor from membership, and spends no accent on either", () => {
    // Three distinct states have to stay distinguishable: resting, the row
    // Enter would act on, and the rows bulk actions would act on. The cursor
    // gets the highlight fill; membership gets the filled checkbox and no fill
    // of its own, so the two can never be read as one another. Accent is
    // reserved for the one focus anchor in the region (the search field).
    const resting = render(<GitHubListItem item={baseIssue} type="issue" />);
    const restingClass = resting.container.querySelector("[role='row']")!.className;
    resting.unmount();

    const active = render(<GitHubListItem item={baseIssue} type="issue" isActive />);
    const activeOption = active.container.querySelector("[role='row']")!;
    expect(activeOption.getAttribute("aria-selected")).toBe("false");
    expect(activeOption.className).not.toBe(restingClass);
    active.unmount();

    const selected = render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        isSelected
        isSelectionActive
        onToggleSelect={vi.fn()}
      />
    );
    const selectedOption = selected.container.querySelector("[role='row']")!;
    expect(selectedOption.getAttribute("aria-selected")).toBe("true");
    // Membership's mark is the checked box, not a fill that competes with the
    // cursor's.
    expect(selectedOption.querySelector("svg.lucide-check")).not.toBeNull();
    expect(selectedOption.className).not.toBe(activeOption.className);

    for (const cls of [restingClass, activeOption.className, selectedOption.className]) {
      expect(cls).not.toMatch(/(?:daintree-accent|accent-primary)(?![\w-])/);
    }
  });

  it("fills the checkbox with neutral ink, never the accent", () => {
    const { container } = render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        isSelected
        isSelectionActive
        onToggleSelect={vi.fn()}
      />
    );
    const checkboxes = container.querySelectorAll("[aria-hidden='true']");
    const classes = Array.from(checkboxes).map((el) => el.getAttribute("class") ?? "");
    expect(classes.some((c) => c.includes("bg-text-primary"))).toBe(true);
    expect(classes.some((c) => c.includes("bg-accent-primary"))).toBe(false);
  });

  it("scopes checkbox hover to icon area via named group", () => {
    const { container } = render(
      <GitHubListItem item={baseIssue} type="issue" onToggleSelect={vi.fn()} />
    );
    const iconWrapper = container.querySelector(".group\\/icon");
    expect(iconWrapper).not.toBeNull();

    const stateIcon = iconWrapper!.querySelector(":scope > span");
    const checkbox = iconWrapper!.querySelector('[data-slot="checkbox"]');

    expect(stateIcon?.className).toContain("group-hover/icon:hidden");
    expect(stateIcon?.className).not.toContain("group-hover:hidden");

    expect(checkbox?.className).toContain("group-hover/icon:flex");
    expect(checkbox?.className).not.toContain("group-hover:flex");
  });

  it("shows checkbox unconditionally when selection is active", () => {
    const { container } = render(
      <GitHubListItem item={baseIssue} type="issue" isSelectionActive onToggleSelect={vi.fn()} />
    );
    const iconWrapper = container.querySelector(".group\\/icon");
    expect(iconWrapper).not.toBeNull();

    const stateIcon = iconWrapper!.querySelector(":scope > span");
    const checkbox = iconWrapper!.querySelector('[data-slot="checkbox"]');

    expect(stateIcon?.className).toContain("hidden");
    expect(stateIcon?.className).not.toContain("group-hover/icon:hidden");

    expect(checkbox?.className).toContain("flex");
    expect(checkbox?.className).not.toContain("group-hover/icon:flex");
  });

  it("calls onToggleSelect when clicking title during active selection", () => {
    const onToggleSelect = vi.fn();
    render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        isSelectionActive
        onToggleSelect={onToggleSelect}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Fix the thing" }));
    // Once, and carrying the event: a title click that also bubbled to the row
    // would toggle twice and land back where it started, and the list reads
    // shiftKey off this event to pick range over single toggle.
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onToggleSelect).toHaveBeenCalledWith(expect.objectContaining({ shiftKey: false }));
    expect(actionService.dispatch).not.toHaveBeenCalled();
  });

  it("renders assignee avatar for issues with assignees", () => {
    const issueWithAssignee: Issue = {
      ...baseIssue,
      assignees: [{ login: "alice", avatarUrl: "https://example.com/alice.png", rawData: null }],
    };
    render(<GitHubListItem item={issueWithAssignee} type="issue" />);
    const slot = screen.getByLabelText("Assigned to alice");
    // The 16px slot asks the forge for a 2× picture.
    const src = new URL(slot.querySelector("img")!.getAttribute("src")!);
    expect(`${src.origin}${src.pathname}`).toBe("https://example.com/alice.png");
    expect(src.searchParams.get("s")).toBe("32");
  });

  it("stacks every assignee's face, lead rightmost, with no count up to three", () => {
    const issueWithMultiple: Issue = {
      ...baseIssue,
      assignees: [
        { login: "alice", avatarUrl: "https://example.com/alice.png", rawData: null },
        { login: "bob", avatarUrl: "https://example.com/bob.png", rawData: null },
        { login: "carol", avatarUrl: "https://example.com/carol.png", rawData: null },
      ],
    };
    const { container } = render(<GitHubListItem item={issueWithMultiple} type="issue" />);
    const slot = screen.getByLabelText("Assigned to alice, bob, carol");
    const faces = Array.from(slot.querySelectorAll("img")).map(
      (img) => new URL(img.getAttribute("src")!).pathname
    );
    expect(faces).toEqual(["/carol.png", "/bob.png", "/alice.png"]);
    expect(container.querySelector('[data-rail-slot="count"]')).toBeNull();
  });

  it("folds assignees past three faces into a count, naming everyone", () => {
    const logins = ["alice", "bob", "carol", "dave", "erin"];
    const issueWithMany: Issue = {
      ...baseIssue,
      assignees: logins.map((login) => ({
        login,
        avatarUrl: `https://example.com/${login}.png`,
        rawData: null,
      })),
    };
    const { container } = render(<GitHubListItem item={issueWithMany} type="issue" />);
    const slot = screen.getByLabelText(`Assigned to ${logins.join(", ")}`);
    const images = Array.from(slot.querySelectorAll("img"));
    expect(images.map((img) => new URL(img.getAttribute("src")!).pathname)).toEqual([
      "/carol.png",
      "/bob.png",
      "/alice.png",
    ]);
    // Every face but the rightmost is cut where its neighbour overlaps it.
    expect(Array.from(slot.children).map((face) => face.className.includes("mask-image"))).toEqual([
      true,
      true,
      false,
    ]);
    expect(container.querySelector('[data-rail-slot="count"]')!.textContent).toBe("+2");
  });

  it("does not render assignee avatar when no assignees", () => {
    const { container } = render(<GitHubListItem item={baseIssue} type="issue" />);
    const avatarImages = container.querySelectorAll("img[alt]");
    expect(avatarImages).toHaveLength(0);
  });

  it("does not render assignee avatar for PRs", () => {
    render(<GitHubListItem item={basePR} type="pr" />);
    expect(screen.queryByLabelText(/^Assigned to/)).toBeNull();
    expect(document.querySelector("img")).toBeNull();
  });

  it("makes creating a worktree the row's primary click, not a hover-only glyph", async () => {
    const onCreateWorktree = vi.fn();
    const { container } = render(
      <GitHubListItem item={baseIssue} type="issue" onCreateWorktree={onCreateWorktree} />
    );
    // The old affordance was an `opacity-0` icon button that only appeared on
    // hover, duplicating a menu item nobody needed twice.
    expect(screen.queryByLabelText("Create worktree")).toBeNull();

    await act(async () => {
      fireEvent.click(container.querySelector("[role='row']")!);
    });
    expect(onCreateWorktree).toHaveBeenCalledWith(baseIssue);
  });

  it("creates a worktree from a fork PR row", async () => {
    const onCreateWorktree = vi.fn();
    const forkPR: PR = { ...basePR, rawData: { isFork: true } };
    const { container } = render(
      <GitHubListItem item={forkPR} type="pr" onCreateWorktree={onCreateWorktree} />
    );
    await act(async () => {
      fireEvent.click(container.querySelector("[role='row']")!);
    });
    expect(onCreateWorktree).toHaveBeenCalledWith(forkPR);
  });

  it("shows comment count for issues with commentCount >= 1", () => {
    render(<GitHubListItem item={{ ...baseIssue, commentCount: 3 }} type="issue" />);
    expect(screen.getByText("3")).toBeTruthy();
  });

  it("hides comment count for issues with commentCount 0", () => {
    render(<GitHubListItem item={{ ...baseIssue, commentCount: 0 }} type="issue" />);
    // The "0" should not appear as a comment count
    const allText = screen.queryAllByText("0");
    expect(allText).toHaveLength(0);
  });

  it("hides comment count for PRs without commentCount", () => {
    const { container } = render(<GitHubListItem item={basePR} type="pr" />);
    const svgs = container.querySelectorAll("svg.lucide-message-square");
    expect(svgs).toHaveLength(0);
  });

  it("renders the issue comment count before labels in the metadata row", () => {
    const issue: Issue = {
      ...baseIssue,
      commentCount: 4,
      labels: [{ name: "enhancement", color: "a2eeef" }],
    };
    const { container } = render(<GitHubListItem item={issue} type="issue" />);
    const commentIcon = container.querySelector("svg.lucide-message-square");
    const label = screen.getByText("enhancement");
    expect(commentIcon).not.toBeNull();
    // DOCUMENT_POSITION_FOLLOWING set => label comes after the comment icon.
    expect(
      commentIcon!.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("renders the PR comment count before the head branch in the metadata row", () => {
    const pr: PR = { ...basePR, commentCount: 6, headRef: "feature/new-thing" };
    const { container } = render(<GitHubListItem item={pr} type="pr" />);
    const commentIcon = container.querySelector("svg.lucide-message-square");
    const headRef = screen.getByText("feature/new-thing");
    expect(commentIcon).not.toBeNull();
    expect(
      commentIcon!.compareDocumentPosition(headRef) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("does not show Copy icon - only # prefix and Check on copy", async () => {
    const { container } = render(<GitHubListItem item={baseIssue} type="issue" />);
    // No Copy icon should exist
    expect(container.querySelector(".lucide-copy")).toBeNull();

    const copyButton = screen.getByLabelText("Copy number 42");
    // Before copy: shows # prefix
    expect(copyButton.textContent).toBe("#42");

    await act(async () => {
      fireEvent.click(copyButton);
    });

    // After copy: Check icon replaces #
    const checkIcon = copyButton.querySelector("svg.lucide-check");
    expect(checkIcon).not.toBeNull();
    // The # yields to the check during the copied state, and the digits stay
    // put so the row does not reflow.
    expect(copyButton.textContent).toBe("42");
  });
  it("keeps the identity slot pinned beside the menu whichever neighbours appear", () => {
    // The reported defect: the trailing rail was a right-anchored flex row of
    // conditional slots, so a worktree glyph or a "+2" count appearing to the
    // RIGHT of the avatar shoved it left and the avatars stopped lining up
    // down the list. jsdom cannot measure the 20px that moved, but it can hold
    // the invariant that produces the column: whatever else the rail holds,
    // the identity slot is the last thing before the always-present menu.
    const withNeighbours = render(
      <GitHubListItem
        item={{
          ...baseIssue,
          assignees: [
            { login: "alice", avatarUrl: "a.png", rawData: null },
            { login: "bob", avatarUrl: "b.png", rawData: null },
          ],
        }}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42 })}
      />
    );
    const crowded = screen.getByLabelText("Assigned to alice, bob");
    expect(crowded.nextElementSibling?.getAttribute("aria-label")).toBe("Actions for #42");
    withNeighbours.unmount();

    render(
      <GitHubListItem
        item={{
          ...baseIssue,
          assignees: [{ login: "alice", avatarUrl: "a.png", rawData: null }],
        }}
        type="issue"
      />
    );
    const bare = screen.getByLabelText("Assigned to alice");
    expect(bare.nextElementSibling?.getAttribute("aria-label")).toBe("Actions for #42");
  });

  it("keeps a PR's check glyph in that same slot", () => {
    render(
      <GitHubListItem
        item={{ ...basePR, ciStatus: "success" }}
        type="pr"
        worktree={makeWorktree({ prNumber: 99 })}
      />
    );
    const ci = screen.getByLabelText("All checks passed");
    expect(ci.nextElementSibling?.getAttribute("aria-label")).toBe("Actions for #99");
  });

  it("states the local worktree as a fact, not as an action it does not perform", () => {
    // The glyph's tooltip used to read "Switch to worktree" on a role="img"
    // span that could not be clicked at all.
    render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42, branch: "fix/thing" })}
      />
    );
    const chip = screen.getByLabelText("Worktree: issue-42-fix on fix/thing");
    expect(chip.textContent).toContain("Worktree");
    expect(chip.querySelector("button")).toBeNull();
  });

  it("marks the worktree the view is standing in", () => {
    render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42 })}
        activeWorktreeId="wt-42"
      />
    );
    const chip = screen.getByLabelText("Active worktree: issue-42-fix");
    expect(chip.textContent).toContain("Current");
  });

  it("describes a detached worktree honestly", () => {
    render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42, isDetached: true, head: "abc1234def" })}
      />
    );
    expect(screen.getByLabelText("Worktree: issue-42-fix (detached at abc1234)")).toBeTruthy();
  });

  it("switches to an existing worktree instead of making a second one", () => {
    const onSwitchToWorktree = vi.fn();
    const onCreateWorktree = vi.fn();
    const { container } = render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42 })}
        onSwitchToWorktree={onSwitchToWorktree}
        onCreateWorktree={onCreateWorktree}
      />
    );
    fireEvent.click(container.querySelector("[role='row']")!);
    expect(onSwitchToWorktree).toHaveBeenCalledWith("wt-42");
    expect(onCreateWorktree).not.toHaveBeenCalled();
  });

  it("surfaces a change request but stays quiet about a review that has not happened", () => {
    const changes = render(
      <GitHubListItem item={{ ...basePR, reviewDecision: "CHANGES_REQUESTED" }} type="pr" />
    );
    expect(screen.getByLabelText("Review: Changes requested")).toBeTruthy();
    changes.unmount();

    // REVIEW_REQUIRED is the resting state of nearly every open PR — printing
    // it would put a word on almost every row to say nothing had happened.
    render(<GitHubListItem item={{ ...basePR, reviewDecision: "REVIEW_REQUIRED" }} type="pr" />);
    expect(screen.queryByLabelText(/^Review:/)).toBeNull();
  });

  it("says nothing about checks a linked PR does not report", () => {
    render(
      <GitHubListItem
        item={{
          ...baseIssue,
          linkedPR: { number: 55, state: "open", url: "https://github.com/test/repo/pull/55" },
        }}
        type="issue"
      />
    );
    const link = screen.getByRole("button", { name: /Open linked pull request #55/ });
    expect(link.getAttribute("aria-label")).not.toContain("CI");
  });

  it("carries the linked PR's own state and checks", () => {
    // Both arrive with the issue and were being thrown away, so a merged
    // linkage and one with failing checks rendered identically.
    render(
      <GitHubListItem
        item={{
          ...baseIssue,
          linkedPR: {
            number: 55,
            state: "merged",
            url: "https://github.com/test/repo/pull/55",
            ciStatus: "failure",
          },
        }}
        type="issue"
      />
    );
    const link = screen.getByRole("button", { name: /Open linked pull request #55/ });
    expect(link.getAttribute("aria-label")).toContain("merged");
    expect(link.getAttribute("aria-label")).toContain("failing");
  });

  it("marks an open linked PR the forge reports as conflicted", () => {
    render(
      <GitHubListItem
        item={{
          ...baseIssue,
          linkedPR: {
            number: 55,
            state: "open",
            url: "https://github.com/test/repo/pull/55",
            mergeState: "conflicts",
          },
        }}
        type="issue"
      />
    );
    const link = screen.getByRole("button", { name: /Open linked pull request #55/ });
    expect(link.getAttribute("aria-label")).toBe(
      "Open linked pull request #55 (open, Merge conflicts)"
    );
    expect(link.querySelector("svg.lucide-git-merge-conflict")).not.toBeNull();
  });

  it("keeps a merged linked PR's checks rather than a conflict it no longer has", () => {
    render(
      <GitHubListItem
        item={{
          ...baseIssue,
          linkedPR: {
            number: 55,
            state: "merged",
            url: "https://github.com/test/repo/pull/55",
            ciStatus: "success",
            mergeState: "conflicts",
          },
        }}
        type="issue"
      />
    );
    const link = screen.getByRole("button", { name: /Open linked pull request #55/ });
    expect(link.getAttribute("aria-label")).toBe(
      "Open linked pull request #55 (merged, CI passing)"
    );
  });

  it("shows the timestamp the panel's sort order implies", () => {
    // Showing "updated" under a "Newest" sort made the ages read out of order
    // against the very list they were sorting.
    const updated = render(<GitHubListItem item={baseIssue} type="issue" />);
    expect(screen.getByText("time:1001")).toBeTruthy();
    updated.unmount();

    render(<GitHubListItem item={baseIssue} type="issue" timeField="created" />);
    expect(screen.getByText("time:1000")).toBeTruthy();
  });

  it("says what the row's own key will do, without repeating what is already named", () => {
    // Every tooltip in this widget is pointer-only — DOM focus stays in the
    // search input by design — so the action contract needs a text home. The
    // state glyph and the worktree chip carry their own names, so saying them
    // again here made the row announce each of them twice. It names the key
    // rather than "activate": the title is a second control inside the row.
    const { container } = render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        worktree={makeWorktree({ issueNumber: 42 })}
        onSwitchToWorktree={vi.fn()}
      />
    );
    const row = container.querySelector("[role='row']")!;
    expect(row.textContent!.split("Press Enter to switch to this worktree")).toHaveLength(2);
    // Named once each by their own elements, and not a second time in the summary.
    expect(screen.getAllByLabelText("Open issue")).toHaveLength(1);
    expect(screen.getAllByLabelText("Worktree: issue-42-fix")).toHaveLength(1);
  });

  it("promises the forge when that is all it is wired to do", () => {
    // The action the model wants is not always the action the caller wired. A
    // row with no `onCreateWorktree` used to fall through to the forge; making
    // the call optional turned it into a row that silently did nothing while
    // still promising creation.
    const { container } = render(<GitHubListItem item={baseIssue} type="issue" />);
    expect(container.querySelector("[role='row']")!.textContent).toContain(
      "Press Enter to open on GitHub"
    );

    fireEvent.click(container.querySelector("[role='row']")!);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://github.com/test/repo/issues/42" },
      { source: "user" }
    );
  });

  it("opens the forge for a closed row rather than doing nothing", () => {
    const onCreateWorktree = vi.fn();
    const { container } = render(
      <GitHubListItem
        item={{ ...baseIssue, state: "closed" }}
        type="issue"
        onCreateWorktree={onCreateWorktree}
      />
    );
    fireEvent.click(container.querySelector("[role='row']")!);
    expect(onCreateWorktree).not.toHaveBeenCalled();
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://github.com/test/repo/issues/42" },
      { source: "user" }
    );
  });

  it.each([
    ["meta", { metaKey: true }],
    ["ctrl", { ctrlKey: true }],
  ])("leaves a %s click to selection rather than the forge", (_name, modifier) => {
    // The row spends no gesture on the forge: the title is already a pointer
    // route to it. A modifier click that opened the browser would have to be
    // checked ahead of selection to stay consistent, so a stray Cmd during a
    // multi-select would launch a browser and dismiss the dropdown.
    const onToggleSelect = vi.fn();
    const onCreateWorktree = vi.fn();
    const { container } = render(
      <GitHubListItem
        item={baseIssue}
        type="issue"
        isSelectionActive
        onToggleSelect={onToggleSelect}
        onCreateWorktree={onCreateWorktree}
      />
    );
    fireEvent.click(container.querySelector("[role='row']")!, { ...modifier, shiftKey: true });
    // The list reads shiftKey off this event to pick range over single toggle,
    // so the event has to arrive intact, not merely arrive.
    expect(onToggleSelect).toHaveBeenCalledWith(expect.objectContaining({ shiftKey: true }));
    expect(onCreateWorktree).not.toHaveBeenCalled();
    expect(actionService.dispatch).not.toHaveBeenCalled();
  });

  it("names a draft pull request's state, which only its glyph carried", () => {
    render(<GitHubListItem item={{ ...basePR, isDraft: true }} type="pr" />);
    expect(screen.getAllByLabelText("Draft pull request").length).toBeGreaterThan(0);
  });
});

/**
 * The skeleton and the row are two drawings of one layout, and for three
 * releases only one of them was maintained: #12294. `RESOURCE_RAIL_SLOT` and
 * `RESOURCE_RAIL_ORDER` are now the single answer to what the rail holds, so
 * these read them rather than restating them — a test that pastes its own copy
 * of the answer is just a third copy that drifts.
 */
describe("skeleton/row parity (#12294)", () => {
  const railOf = (root: HTMLElement): HTMLElement => {
    const rails = root.querySelectorAll("[data-rail]");
    // One rail per row. Scoping to it keeps a nested marker from standing in
    // for the real slot and masking a wrong box on the one that lays out.
    expect(rails).toHaveLength(1);
    return rails[0] as HTMLElement;
  };

  /** The rail's DIRECT children — anything deeper is content, not a slot. */
  const slotsOf = (root: HTMLElement): Map<string | null, Element> => {
    const entries = Array.from(railOf(root).children).map(
      (child) => [child.getAttribute("data-rail-slot"), child] as const
    );
    expect(new Set(entries.map(([id]) => id)).size).toBe(entries.length);
    return new Map(entries);
  };

  const slotIds = (root: HTMLElement): (string | null)[] =>
    Array.from(railOf(root).children).map((child) => child.getAttribute("data-rail-slot"));

  /** Whole tokens only — `toContain` on the string would accept `w-40` for `w-4`. */
  const expectTokens = (el: Element, classes: string) => {
    const present = Array.from(el.classList);
    for (const token of classes.split(" ").filter(Boolean)) {
      expect(present).toContain(token);
    }
  };

  const skeleton = (type: "issue" | "pr") =>
    render(<GitHubResourceRowsSkeleton count={1} type={type} />);

  /** A row of each type carrying every slot its rail can draw. */
  const maximal: { issue: Issue; pr: PR } = {
    issue: {
      ...baseIssue,
      // Four: the count appears only past the three faces the stack draws.
      assignees: ["alice", "bob", "carol", "dave"].map((login) => ({
        login,
        avatarUrl: `${login}.png`,
        rawData: null,
      })),
    },
    pr: { ...basePR, ciStatus: "success" },
  };

  const loaded = (type: "issue" | "pr", extra: Record<string, unknown> = {}) =>
    render(
      <GitHubListItem
        item={maximal[type]}
        type={type}
        worktree={makeWorktree({ [type === "issue" ? "issueNumber" : "prNumber"]: 1 })}
        {...extra}
      />
    );

  for (const type of ["issue", "pr"] as const) {
    const order = RESOURCE_RAIL_ORDER[type];

    it(`renders every ${type} rail slot the shared order names, and nothing else`, () => {
      expect(slotIds(loaded(type).container)).toEqual([...order]);
    });

    it(`keeps the ${type} menu last, so the identity column cannot slide`, () => {
      // Everything of variable width sits to the LEFT of the identity slot,
      // which sits immediately before the always-present menu. Reordering the
      // count past the menu keeps the old adjacency test green but moves the
      // avatar column the moment a count appears.
      expect(order[order.length - 1]).toBe("menu");
      expect(order.indexOf("menu")).toBe(order.length - 1);
    });

    it(`reserves every fixed-width ${type} slot at the row's own box`, () => {
      const rowSlots = slotsOf(loaded(type).container);
      const boneSlots = slotsOf(skeleton(type).container);

      for (const id of order) {
        const slot = RESOURCE_RAIL_SLOT[id];
        if (!slot.box) {
          // Nothing to hold open: its width is whatever it ends up carrying.
          expect(slot.bone).toBeNull();
          expect(boneSlots.has(id)).toBe(false);
          continue;
        }
        // A slot with a fixed width MUST be reserved. Deriving this from the
        // box rather than from `bone` is the point — reading `bone` on both
        // sides would let deleting one delete the expectation that caught it.
        expect(slot.bone).not.toBeNull();
        expectTokens(rowSlots.get(id)!, `${RAIL_SLOT} ${slot.box}`);
        expectTokens(boneSlots.get(id)!, `${RAIL_SLOT} ${slot.box}`);
      }
    });

    it(`spaces the ${type} rail identically on both sides`, () => {
      expectTokens(railOf(loaded(type).container), RESOURCE_RAIL);
      expectTokens(railOf(skeleton(type).container), RESOURCE_RAIL);
    });

    it(`places the ${type} state mark where every loaded branch places it`, () => {
      // The dropdown always passes `onToggleSelect`, so the selection wrapper
      // is the branch that actually ships — testing only the other one would
      // have missed the offset this issue was filed for.
      for (const extra of [{}, { onToggleSelect: vi.fn() }]) {
        const row = loaded(type, extra);
        expectTokens(row.container.querySelector("[data-state-mark]")!, RESOURCE_ROW_STATE_MARK);
        row.unmount();
      }

      const bone = skeleton(type).container.querySelector("[data-state-mark]")!;
      expectTokens(bone, RESOURCE_ROW_STATE_MARK);
      expectTokens(bone, RESOURCE_STATE_BONE[type]);
    });

    it(`draws both ${type} rows to the height Virtuoso lays them out on`, () => {
      const row = loaded(type).container.querySelector("[role='row']") as HTMLElement;
      expect(row.style.height).toBe(`${RESOURCE_ITEM_HEIGHT_PX}px`);
      const bone = skeleton(type).container.querySelector(
        '[aria-hidden="true"] > div'
      ) as HTMLElement;
      expect(bone.style.height).toBe(`${RESOURCE_ITEM_HEIGHT_PX}px`);
    });
  }

  it("draws the loading mark round only for the type whose glyph is round", () => {
    // Anchored to the glyphs, not to each other: `CircleDot`/`CheckCircle2`
    // are circles and none of `getPrStateGlyph`'s four are, so asserting only
    // that the two differ would be satisfied by swapping them.
    expect(RESOURCE_STATE_BONE.issue).toBe("rounded-full");
    expect(RESOURCE_STATE_BONE.pr).not.toBe("rounded-full");
  });
});

describe("row controls that must not steal the grid's focus", () => {
  afterEach(() => {
    cleanup();
  });

  it("draws the selection mark as a square checkbox, never a round one", () => {
    const { container } = render(
      <GitHubListItem item={baseIssue} type="issue" isSelectionActive onToggleSelect={vi.fn()} />
    );
    const mark = container.querySelector('[data-slot="checkbox"]');
    expect(mark).not.toBeNull();
    const tokens = mark!.className.split(/\s+/);
    // Bare `rounded` resolves to the 10px step here, which on a 16px box reads
    // as a radio; `rounded-full` is a radio outright.
    expect(tokens).not.toContain("rounded");
    expect(tokens).not.toContain("rounded-full");
  });

  it("keeps DOM focus where it is when any in-row control is pressed", () => {
    const withLinkedPr: Issue = {
      ...baseIssue,
      linkedPR: { number: 77, state: "open", url: "https://github.com/o/r/pull/77" },
    };
    const { container } = render(
      <GitHubListItem item={withLinkedPr} type="issue" isSelectionActive onToggleSelect={vi.fn()} />
    );
    const controls = [
      ...container.querySelectorAll<HTMLElement>('button[tabindex="-1"]'),
      // The actions trigger opens a menu, which is allowed to take focus; the
      // menu hands it back to the search field when it closes.
    ].filter((el) => el.getAttribute("aria-haspopup") !== "menu");
    expect(controls.length).toBeGreaterThan(3);
    for (const control of controls) {
      // `fireEvent` returns false when the default was prevented — a pressed
      // native button would otherwise take focus off the search field.
      expect(fireEvent.mouseDown(control), control.getAttribute("aria-label") ?? "").toBe(false);
    }
  });
});
