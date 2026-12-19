/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import type { ReactNode } from "react";
import { WorktreeHeader, type WorktreeHeaderProps } from "../WorktreeHeader";
import { collapsedAlarmDescriptionId } from "../CollapsedAlarmPill";
import { worktreeRowDescriptionId } from "../rowDescriptions";
import type { WorktreeState } from "@shared/types";
import type { NormalizedPRState } from "@shared/types/forge";
import { TooltipProvider } from "@/components/ui/tooltip";
import { actionService } from "@/services/ActionService";
import { UI_DOHERTY_THRESHOLD } from "@/lib/animationUtils";

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (children: ReactNode) => children };
});

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = ResizeObserverStub as typeof ResizeObserver;
  }
});

let mockMissingCredential = false;

vi.mock("@/hooks/useForgeTooltip", () => ({
  useIssueTooltip: () => ({
    data: null,
    loading: false,
    error: null,
    missingCredential: mockMissingCredential,
    providerId: "daintree.github.github",
    fetchTooltip: vi.fn(),
    reset: vi.fn(),
  }),
  usePRTooltip: () => ({
    data: null,
    loading: false,
    error: null,
    missingCredential: mockMissingCredential,
    providerId: "daintree.github.github",
    fetchTooltip: vi.fn(),
    reset: vi.fn(),
  }),
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: vi.fn(),
  },
}));

const noop = () => {};

function prLinked(num: number, state: NormalizedPRState = "open") {
  return {
    linked: {
      providerId: "daintree.github.github",
      pr: {
        ref: {
          providerId: "daintree.github.github",
          owner: "",
          repo: "",
          number: num,
          rawData: null,
        },
        state: state as NormalizedPRState,
        url: `https://github.com/test/repo/pull/${num}`,
      },
    },
  };
}

const baseWorktree: WorktreeState = {
  id: "test-wt",
  worktreeId: "test-wt",
  path: "/tmp/test-wt",
  name: "test-branch",
  branch: "feature/test",
  isCurrent: false,
  isMainWorktree: false,
  worktreeChanges: null,
  lastActivityTimestamp: null,
};

const baseMenu: WorktreeHeaderProps["menu"] = {
  launchAgents: [],
  recipes: [],
  runningRecipeId: null,
  counts: { grid: 0, dock: 0, active: 0, completed: 0, all: 0, waiting: 0, working: 0 },
  onCopyContextFull: noop,
  onCopyContextModified: noop,
  onCopyPath: noop,
  onCopyBranchName: noop,
  onOpenEditor: noop,
  onRevealInFinder: noop,
  onRunRecipe: noop,
  onDockAll: noop,
  onMaximizeAll: noop,
  onCloseAll: noop,
  onTerminateAll: noop,
  onClearHistory: noop,
  onResetRenderers: noop,
  onSelectAllAgents: noop,
  onSelectWaitingAgents: noop,
  onSelectWorkingAgents: noop,
};

function renderHeader(overrides: Partial<WorktreeHeaderProps> = {}) {
  return render(
    <TooltipProvider>
      <WorktreeHeader
        worktree={baseWorktree}
        isActive={false}
        isMainWorktree={false}
        isPinned={false}
        branchLabel="feature/test"
        badges={{}}
        gitStateIndicator={null}
        menu={baseMenu}
        {...overrides}
      />
    </TooltipProvider>
  );
}

describe("WorktreeHeader menu button", () => {
  it("renders the more actions button with correct aria-label", () => {
    renderHeader();
    const button = screen.getByTestId("worktree-actions-menu");
    expect(button).toBeDefined();
    expect(button.getAttribute("aria-label")).toBe("More actions");
  });
});

describe("WorktreeHeader PR-originated headline (#8888)", () => {
  it("shows the PR title as the primary headline when sourcePrNumber is set", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        sourcePrNumber: 314,
        linked: {
          providerId: "github",
          pr: {
            ref: { providerId: "github", owner: "o", repo: "r", number: 314, rawData: null },
            title: "Fix flaky terminal search",
            url: "https://github.com/o/r/pull/314",
            state: "open",
          },
        },
        issueNumber: 99,
      } as WorktreeState,
      badges: { onOpenPR: noop, onOpenIssue: noop },
    });

    // The title is words, not the link (#15864): the PR opens from its own
    // number-only reference in the stack below.
    expect(screen.getByTestId("worktree-headline-title").textContent).toBe(
      "Fix flaky terminal search"
    );
    expect(screen.getByTestId("worktree-headline-title").closest("button")).toBeNull();
    const prButton = screen.getByRole("button", { name: /pull request #314/ });
    expect(prButton.getAttribute("aria-label")).not.toContain("Fix flaky terminal search");
  });

  it.each([
    ["no title yet", { sourcePrNumber: 314 }],
    ["an empty title", { sourcePrNumber: 314, prTitle: "" }],
  ])("names a PR headline with %s by its number once the cold window passes", (_name, fields) => {
    // The headline is words now, so the number fallback the badge used to
    // draw has to come from the headline itself, or the card names nothing.
    vi.useFakeTimers();
    try {
      renderHeader({
        worktree: { ...baseWorktree, ...fields } as WorktreeState,
        badges: { onOpenPR: noop },
      });
      expect(screen.getByTestId("worktree-headline-title").textContent).toBe("");
      act(() => {
        vi.advanceTimersByTime(UI_DOHERTY_THRESHOLD);
      });
      expect(screen.getByTestId("worktree-headline-title").textContent).toBe("#314");
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the flat prTitle when linked.pr is not yet populated", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        sourcePrNumber: 314,
        prTitle: "Eager PR title",
      } as WorktreeState,
      badges: { onOpenPR: noop },
    });
    expect(screen.getByText("Eager PR title")).toBeDefined();
  });

  it("drops the PR headline once sourcePrNumber is cleared (branch rename)", () => {
    const { rerender } = renderHeader({
      worktree: {
        ...baseWorktree,
        sourcePrNumber: 314,
        prTitle: "Eager PR title",
      } as WorktreeState,
      badges: { onOpenPR: noop },
    });
    expect(screen.getByText("Eager PR title")).toBeDefined();

    // Simulate clearPRInfo() firing on a branch change: sourcePrNumber and the
    // flat PR fields are gone, so the headline must revert to the branch label.
    rerender(
      <TooltipProvider>
        <WorktreeHeader
          worktree={{ ...baseWorktree } as WorktreeState}
          isActive={false}
          isMainWorktree={false}
          isPinned={false}
          branchLabel="feature/test"
          badges={{}}
          gitStateIndicator={null}
          menu={baseMenu}
        />
      </TooltipProvider>
    );
    expect(screen.queryByText("Eager PR title")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open pull request/ })).toBeNull();
  });
});

describe("WorktreeHeader issue title headline", () => {
  it("shows issue title as primary headline when issueTitle is available", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        issueNumber: 2907,
        issueTitle: "Add terminal recipe editor coverage",
      },
      badges: { onOpenIssue: noop },
    });

    expect(screen.getByTestId("worktree-headline-title").textContent).toBe(
      "Add terminal recipe editor coverage"
    );
    expect(screen.getByTestId("worktree-headline-title").closest("button")).toBeNull();
    // The issue opens from its own reference, by number, rather than the title.
    expect(screen.getByRole("button", { name: "Open issue #2907" })).toBeDefined();
  });

  it("uses branch name as primary headline when no issueTitle", () => {
    renderHeader({
      worktree: { ...baseWorktree, issueNumber: undefined, issueTitle: undefined },
      branchLabel: "feature/my-branch",
    });

    expect(screen.queryByRole("button", { name: /Open issue/ })).toBeNull();
    expect(screen.getByText("feature/my-branch")).toBeDefined();
  });

  it("shows branch label in secondary row when issue title is headline", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        issueNumber: 100,
        issueTitle: "Fix the thing",
      },
      branchLabel: "feature/fix-the-thing",
    });

    expect(screen.getByText("Fix the thing")).toBeDefined();
    expect(screen.getByText("feature/fix-the-thing")).toBeDefined();
  });

  it("does not show duplicate issue badge in lower row when issue is headline", () => {
    const { container } = renderHeader({
      worktree: {
        ...baseWorktree,
        issueNumber: 100,
        issueTitle: "Fix the thing",
      },
      badges: { onOpenIssue: noop },
    });

    const issueButtons = container.querySelectorAll('button[aria-label*="Open issue"]');
    expect(issueButtons.length).toBe(1);
  });

  it("shows PR badge even when issue title is headline", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        issueNumber: 100,
        issueTitle: "Fix the thing",
        prNumber: 101,
        prState: "open",
        ...prLinked(101),
      },
      badges: { onOpenIssue: noop, onOpenPR: noop },
    });

    expect(screen.getByText("Fix the thing")).toBeDefined();
    expect(screen.getByRole("button", { name: /pull request #101/ })).toBeDefined();
  });

  it("uses branch name as headline when issueNumber exists but issueTitle is missing", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        issueNumber: 100,
        issueTitle: undefined,
      },
      branchLabel: "feature/something",
      badges: { onOpenIssue: noop },
    });

    // Branch name should be the primary headline (no headline-level issue button)
    expect(screen.getByText("feature/something")).toBeDefined();
    // Issue badge should still appear in secondary row with #100 fallback
    const issueButton = screen.getByRole("button", { name: /Open issue #100/ });
    expect(issueButton).toBeDefined();
  });

  it("uses branch name as headline for main worktree even with issue title", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        isMainWorktree: true,
        issueNumber: 100,
        issueTitle: "Some issue",
      },
      isMainWorktree: true,
      branchLabel: "main",
    });

    // Main worktree can still have an issue — it should show as headline if present
    expect(screen.getByText("Some issue")).toBeDefined();
  });
});

describe("WorktreeHeader primary worktree standard branch layout", () => {
  const mainWorktree: WorktreeState = {
    ...baseWorktree,
    isMainWorktree: true,
    name: "daintree-app",
    branch: "main",
  };

  it("renders project name as headline when isMainOnStandardBranch and no issue title", () => {
    renderHeader({
      worktree: mainWorktree,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
    });
    const projectName = screen.getByTestId("primary-worktree-project-name");
    expect(projectName.textContent).toBe("daintree-app");
  });

  it("renders branch label in secondary row", () => {
    renderHeader({
      worktree: mainWorktree,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
    });
    expect(screen.getByTestId("primary-worktree-project-name")).toBeDefined();
    expect(screen.getByText("main")).toBeDefined();
  });

  it("styles the project name by liveness, not by selection", () => {
    const nameClass = (overrides: Partial<WorktreeHeaderProps>) => {
      const view = renderHeader({
        worktree: mainWorktree,
        isMainWorktree: true,
        isMainOnStandardBranch: true,
        branchLabel: "main",
        ...overrides,
      });
      const className = view.getByTestId("primary-worktree-project-name").className;
      view.unmount();
      return className;
    };

    // A live card's name reads the same selected or not; the card's fill and
    // edge mark the selection. An idle (muted) card's name steps down.
    const activeLive = nameClass({ isActive: true, isMuted: false });
    const inactiveLive = nameClass({ isActive: false, isMuted: false });
    const inactiveMuted = nameClass({ isActive: false, isMuted: true });
    expect(inactiveLive).toBe(activeLive);
    expect(inactiveMuted).not.toBe(inactiveLive);
  });

  it("falls back to BranchLabel when isMainOnStandardBranch is false", () => {
    renderHeader({
      worktree: { ...mainWorktree, branch: "feature/test" },
      isMainWorktree: true,
      isMainOnStandardBranch: false,
      branchLabel: "feature/test",
    });
    expect(screen.queryByTestId("primary-worktree-project-name")).toBeNull();
    expect(screen.getByText("feature/test")).toBeDefined();
  });

  it("uses issue title as headline even when isMainOnStandardBranch if issue exists", () => {
    renderHeader({
      worktree: { ...mainWorktree, issueNumber: 100, issueTitle: "Some issue" },
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
    });
    expect(screen.queryByTestId("primary-worktree-project-name")).toBeNull();
    expect(screen.getByText("Some issue")).toBeDefined();
  });

  it("applies muted styling to project name when isMuted", () => {
    renderHeader({
      worktree: mainWorktree,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      isActive: false,
      isMuted: true,
      branchLabel: "main",
    });
    const projectName = screen.getByTestId("primary-worktree-project-name");
    // De-emphasised, but still readable. This is the card's headline — the
    // only thing naming which worktree it is — and `text-text-muted` has no
    // dark-theme contrast floor in this cohort (2.22:1 on namib), so the
    // muting comes off the weight rather than the tone.
    const muted = projectName.className;
    expect(muted).not.toContain("text-text-muted");
    expect(muted).toContain("text-text-secondary");
    expect(muted).toContain("font-normal");
  });
});

describe("WorktreeHeader plan file badge", () => {
  it("renders plan badge when hasPlanFile is true and onOpenPlan is provided", () => {
    const onOpenPlan = vi.fn();
    renderHeader({
      worktree: { ...baseWorktree, hasPlanFile: true, planFilePath: "TODO.md" },
      badges: { onOpenPlan },
    });

    const planButton = screen.getByRole("button", { name: /plan file/ });
    expect(planButton).toBeDefined();
    expect(screen.getByText("TODO.md")).toBeDefined();
  });

  it("does not render plan badge when hasPlanFile is false", () => {
    const onOpenPlan = vi.fn();
    renderHeader({
      worktree: { ...baseWorktree, hasPlanFile: false },
      badges: { onOpenPlan },
    });

    expect(screen.queryByRole("button", { name: /plan file/ })).toBeNull();
  });

  it("does not render plan badge when hasPlanFile is true but onOpenPlan is not provided", () => {
    renderHeader({
      worktree: { ...baseWorktree, hasPlanFile: true, planFilePath: "PLAN.md" },
      badges: {},
    });

    expect(screen.queryByRole("button", { name: /plan file/ })).toBeNull();
  });
});

describe("WorktreeHeader click bubbling", () => {
  function renderHeaderInWrapper(overrides: Partial<WorktreeHeaderProps> = {}) {
    const onParentClick = vi.fn();
    const result = render(
      <TooltipProvider>
        <div onClick={onParentClick} data-testid="parent-wrapper">
          <WorktreeHeader
            worktree={baseWorktree}
            isActive={false}
            isMainWorktree={false}
            isPinned={false}
            branchLabel="feature/test"
            badges={{}}
            gitStateIndicator={null}
            menu={baseMenu}
            {...overrides}
          />
        </div>
      </TooltipProvider>
    );
    return { ...result, onParentClick };
  }

  // The card ignores clicks on its controls (cardClickTarget.ts), so whether a
  // reference's click reaches this wrapper no longer decides anything; what
  // matters is that the reference does its one thing on the first click on any
  // card (#15864). The rendered card suite pins that nothing selects.
  it.each([false, true])("issue reference opens on the first click, isActive=%s", (isActive) => {
    const onOpenIssue = vi.fn();
    renderHeaderInWrapper({
      worktree: { ...baseWorktree, issueNumber: 42, issueTitle: "Test issue" },
      badges: { onOpenIssue },
      isActive,
    });

    fireEvent.click(screen.getByRole("button", { name: /Open issue #42/ }));
    expect(onOpenIssue).toHaveBeenCalledOnce();
  });

  it.each([false, true])("PR reference opens on the first click, isActive=%s", (isActive) => {
    const onOpenPR = vi.fn();
    renderHeaderInWrapper({
      worktree: { ...baseWorktree, ...prLinked(101), prNumber: 101, prState: "open" },
      badges: { onOpenPR },
      isActive,
    });

    fireEvent.click(screen.getByRole("button", { name: /pull request #101/ }));
    expect(onOpenPR).toHaveBeenCalledOnce();
  });

  it.each([false, true])("plan file opens on the first click, isActive=%s", (isActive) => {
    const onOpenPlan = vi.fn();
    renderHeaderInWrapper({
      worktree: { ...baseWorktree, hasPlanFile: true, planFilePath: "TODO.md" },
      badges: { onOpenPlan },
      isActive,
    });

    fireEvent.click(screen.getByRole("button", { name: /plan file/ }));
    expect(onOpenPlan).toHaveBeenCalledOnce();
  });

  it("names every reference the same way on an active and an inactive card", () => {
    const worktree = {
      ...baseWorktree,
      issueNumber: 42,
      issueTitle: "Test issue",
      prNumber: 101,
      prState: "open" as const,
      ...prLinked(101),
      hasPlanFile: true,
      planFilePath: "TODO.md",
    };
    const names = (isActive: boolean) => {
      const { unmount } = renderHeaderInWrapper({
        worktree,
        badges: { onOpenIssue: vi.fn(), onOpenPR: vi.fn(), onOpenPlan: vi.fn() },
        isActive,
      });
      const buttons = [/Open issue #42/, /pull request #101/, /plan file/].map((name) =>
        screen.getByRole("button", { name })
      );
      const read = buttons.map((b) => [
        b.getAttribute("aria-label"),
        b.getAttribute("aria-disabled"),
      ]);
      unmount();
      return read;
    };

    const inactive = names(false);
    expect(inactive).toEqual(names(true));
    // None of them is refused on a card that is not the current one.
    for (const [, disabled] of inactive) expect(disabled).toBeNull();
    expect(inactive[2]?.[0]).toBe("Open plan file TODO.md");
  });

  it("more actions button click does NOT bubble to parent", () => {
    const { onParentClick } = renderHeaderInWrapper();

    const menuButton = screen.getByTestId("worktree-actions-menu");
    fireEvent.click(menuButton);
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it("collapse button click does NOT bubble to parent", () => {
    const onToggleCollapse = vi.fn((e: React.MouseEvent) => e.stopPropagation());
    const { onParentClick } = renderHeaderInWrapper({
      canCollapse: true,
      onToggleCollapse,
    });

    const collapseButton = screen.getByRole("button", { name: /Collapse card/ });
    fireEvent.click(collapseButton);
    expect(onToggleCollapse).toHaveBeenCalledOnce();
    expect(onParentClick).not.toHaveBeenCalled();
  });
});

describe("WorktreeHeader reference hover treatment (#15864)", () => {
  // A reference that only answered the pointer on the active card told the
  // user its click did something different elsewhere. Every reference now
  // opens from any card, so its styling cannot depend on selection either.
  function referenceClasses(isActive: boolean, variant: "sidebar" | "grid") {
    const { unmount } = renderHeader({
      worktree: {
        ...baseWorktree,
        issueNumber: 42,
        issueTitle: "Test issue",
        prNumber: 101,
        prState: "open",
        ...prLinked(101),
        hasPlanFile: true,
        planFilePath: "TODO.md",
      },
      badges: { onOpenIssue: noop, onOpenPR: noop, onOpenPlan: noop },
      isActive,
      variant,
    });
    const classes = [/Open issue #42/, /pull request #101/, /plan file/].map((name) => {
      const button = screen.getByRole("button", { name });
      return [button, ...button.querySelectorAll("*")].map((el) => el.getAttribute("class"));
    });
    unmount();
    return classes;
  }

  it.each(["sidebar", "grid"] as const)(
    "%s: styles each reference the same on an active and an inactive card",
    (variant) => {
      const inactive = referenceClasses(false, variant);
      expect(inactive).toEqual(referenceClasses(true, variant));
      // And each has a hover state of its own, whatever its colour.
      for (const classes of inactive) {
        expect(classes.some((c) => /(^|\s)(group-)?hover:/.test(c ?? ""))).toBe(true);
      }
    }
  );
});

const allZeroStates = {
  working: 0,
  running: 0,
  waiting: 0,
  directing: 0,
  idle: 0,
  completed: 0,
  exited: 0,
} as const;

describe("WorktreeHeader collapsed session indicators", () => {
  it("renders session indicators when collapsed with sessions", () => {
    renderHeader({
      isCollapsed: true,
      sessionTotal: 3,
      sessionStates: { ...allZeroStates, working: 2, waiting: 1 },
    });
    const container = screen.getByTestId("collapsed-session-indicators");
    expect(container).toBeDefined();
    expect(container.getAttribute("aria-label")).toBe("3 terminals: 2 working, 1 waiting");
  });

  it("does not render session indicators when sessionTotal is 0", () => {
    renderHeader({
      isCollapsed: true,
      sessionTotal: 0,
      sessionStates: allZeroStates,
    });
    expect(screen.queryByTestId("collapsed-session-indicators")).toBeNull();
  });

  it("keeps session indicators on the sidebar title row when expanded", () => {
    // The waiting ring lands in the same column whether or not the card is open.
    renderHeader({
      isCollapsed: false,
      sessionTotal: 3,
      sessionStates: { ...allZeroStates, working: 2, waiting: 1 },
    });
    expect(screen.getByTestId("collapsed-session-indicators")).toBeDefined();
  });

  it("does not render session indicators on an expanded grid card", () => {
    renderHeader({
      isCollapsed: false,
      variant: "grid",
      sessionTotal: 3,
      sessionStates: { ...allZeroStates, working: 2, waiting: 1 },
    });
    expect(screen.queryByTestId("collapsed-session-indicators")).toBeNull();
  });

  it("orders states by STATE_PRIORITY (working before waiting)", () => {
    renderHeader({
      isCollapsed: true,
      sessionTotal: 3,
      sessionStates: { ...allZeroStates, waiting: 1, working: 2 },
    });
    const indicators = screen.getByTestId("collapsed-session-indicators");
    const badges = indicators.querySelectorAll(":scope > span[aria-hidden='true']");
    expect(badges.length).toBe(2);
    expect(Array.from(badges, (b) => b.getAttribute("data-state"))).toEqual(["working", "waiting"]);
  });

  it("does not render when sessionStates is not provided", () => {
    renderHeader({ isCollapsed: true });
    expect(screen.queryByTestId("collapsed-session-indicators")).toBeNull();
  });

  it("does not render when all sessions are idle", () => {
    renderHeader({
      isCollapsed: true,
      sessionTotal: 3,
      sessionStates: { ...allZeroStates, idle: 3 },
    });
    expect(screen.queryByTestId("collapsed-session-indicators")).toBeNull();
  });
});

describe("WorktreeHeader cleanup button", () => {
  it("keeps the cleanup button neutral until it is pointed at or focused", () => {
    renderHeader({ onCleanupWorktree: vi.fn() });
    const button = screen.getByTestId("worktree-cleanup-button");
    // Sidebar chrome is quiet at rest; the red belongs to the interaction and
    // to the confirm, not to a resting icon.
    const restingDanger = button.className
      .split(/\s+/)
      .filter((c) => c.includes("status-error") && !/^(hover|focus-visible):/.test(c));
    expect(restingDanger).toEqual([]);
    expect(button.className).toMatch(/(^|\s)hover:text-status-error(\s|$)/);
    // Nor does it borrow the merged badge's colour and compete with it.
    expect(button.className).not.toContain("text-pr-merged");
  });

  it("does not render the cleanup button when onCleanupWorktree is omitted", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "Delete worktree" })).toBeNull();
    expect(screen.queryByTestId("worktree-cleanup-button")).toBeNull();
  });

  it.each([
    { isActive: false, isCollapsed: false },
    { isActive: false, isCollapsed: true },
    { isActive: true, isCollapsed: false },
  ])("draws the toolbar at full strength (active=$isActive, collapsed=$isCollapsed)", (state) => {
    renderHeader({ onCleanupWorktree: vi.fn(), ...state });
    const wrapper = screen.getByTestId("worktree-actions-wrapper");
    // A faded toolbar put enabled controls under 3:1; the buttons' own ink
    // is the only rest treatment, the same on every card.
    expect(wrapper.className).not.toMatch(/(^|\s)opacity-/);
    expect(wrapper.contains(screen.getByTestId("worktree-cleanup-button"))).toBe(true);
  });

  it("renders the cleanup button as the first action in the wrapper", () => {
    renderHeader({
      onCleanupWorktree: vi.fn(),
      canCollapse: true,
      onToggleCollapse: noop,
    });
    const wrapper = screen.getByTestId("worktree-actions-wrapper");
    const cleanupButton = screen.getByTestId("worktree-cleanup-button");
    expect(wrapper.firstElementChild).toBe(cleanupButton);
  });

  it("calls onCleanupWorktree and stops propagation when clicked", () => {
    const onCleanupWorktree = vi.fn();
    const onParentClick = vi.fn();
    render(
      <TooltipProvider>
        <div onClick={onParentClick} data-testid="parent-wrapper">
          <WorktreeHeader
            worktree={baseWorktree}
            isActive={false}
            isMainWorktree={false}
            isPinned={false}
            branchLabel="feature/test"
            badges={{}}
            gitStateIndicator={null}
            menu={baseMenu}
            onCleanupWorktree={onCleanupWorktree}
          />
        </div>
      </TooltipProvider>
    );

    const button = screen.getByRole("button", { name: "Delete worktree" });
    fireEvent.click(button);
    expect(onCleanupWorktree).toHaveBeenCalledOnce();
    expect(onParentClick).not.toHaveBeenCalled();
  });
});

function ciFailureLinked(num: number) {
  return {
    linked: {
      providerId: "daintree.github.github",
      pr: {
        ref: {
          providerId: "daintree.github.github",
          owner: "",
          repo: "",
          number: num,
          rawData: null,
        },
        state: "open" as NormalizedPRState,
        url: `https://github.com/test/repo/pull/${num}`,
        ciStatus: {
          state: "failure" as const,
          total: 1,
          passed: 0,
          failed: 1,
          pending: 0,
          rawData: null,
        },
      },
    },
  };
}

describe("WorktreeHeader collapsed alarm pill", () => {
  it("renders the pill with CI-failed treatment when collapsed and CI failed", () => {
    renderHeader({
      isCollapsed: true,
      worktree: { ...baseWorktree, ...ciFailureLinked(101) },
    });
    const pill = screen.getByTestId("collapsed-alarm-pill");
    expect(pill.getAttribute("data-alarm-kind")).toBe("ci-failed");
    expect(pill.className).toContain("text-status-error");
    // The label moved into the tooltip and the accessible name; the mark on the
    // row is a glyph, so it carries no text of its own.
    expect(pill.textContent).toBe("");
    // The whole name, not a substring: the fixture reports 1 of 1 check
    // failing, so a `contains` would still pass if the counts stopped being
    // forwarded and the detail fell back to its countless wording.
    expect(pill.getAttribute("aria-label")).toBe("CI failed — 1 of 1 check failing");
  });

  it("renders the pill with warning treatment for GitHub auth-failed remote", () => {
    renderHeader({
      isCollapsed: true,
      worktree: {
        ...baseWorktree,
        fetchAuthFailed: true,
        matchedForgeProviderId: "daintree.github.github",
      },
    });
    const pill = screen.getByTestId("collapsed-alarm-pill");
    expect(pill.getAttribute("data-alarm-kind")).toBe("auth-failed");
    expect(pill.className).toContain("text-status-warning");
  });

  it("suppresses the auth-failed pill for non-GitHub remotes (matches expanded gating)", () => {
    renderHeader({
      isCollapsed: true,
      worktree: {
        ...baseWorktree,
        fetchAuthFailed: true,
        matchedForgeProviderId: null,
      },
    });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("does not raise the pill for upstream drift alone", () => {
    // Drift is ambient: most branches are a few commits behind, and a pill on
    // each of them buried the one that failed CI.
    renderHeader({
      isCollapsed: true,
      worktree: { ...baseWorktree, behindCount: 3 },
    });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("does not raise the pill for base-only drift", () => {
    renderHeader({
      isCollapsed: true,
      worktree: {
        ...baseWorktree,
        behindCount: 0,
        baseBehindCount: 4,
        baseBranchName: "develop",
        baseCompareRef: "upstream/develop",
      },
    });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("does not duplicate gitStateIndicator for detached HEAD", () => {
    // gitStateIndicator already labels detached in the title row;
    // computeAlarmTier deliberately excludes detached so collapsed rows
    // don't end up with two side-by-side "detached"/"Detached" labels.
    renderHeader({
      isCollapsed: true,
      worktree: { ...baseWorktree, isDetached: true },
      gitStateIndicator: { kind: "detached", label: "detached", tone: "warning" },
    });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
    expect(screen.getByText("detached")).toBeDefined();
  });

  it("does not render when collapsed but no alarm fires", () => {
    renderHeader({ isCollapsed: true });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("leaves a failed CI to the PR badge on an expanded sidebar card, rather than saying it twice", () => {
    renderHeader({
      isCollapsed: false,
      worktree: { ...baseWorktree, ...ciFailureLinked(101) },
    });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
    expect(screen.getByText("#101")).toBeTruthy();
  });

  it("raises a failed CI on an expanded main card, whose stack has no PR line", () => {
    renderHeader({
      isCollapsed: false,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      worktree: { ...baseWorktree, ...ciFailureLinked(101) },
    });
    expect(screen.getByTestId("collapsed-alarm-pill").getAttribute("data-alarm-kind")).toBe(
      "ci-failed"
    );
  });

  it("does not render on an expanded grid card, even with a CI failure", () => {
    renderHeader({
      isCollapsed: false,
      variant: "grid",
      worktree: { ...baseWorktree, ...ciFailureLinked(101) },
    });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("does not fire a stale CI-failed alarm when the linked PR is closed", () => {
    const closed = ciFailureLinked(101);
    closed.linked.pr.state = "closed";
    renderHeader({ isCollapsed: true, worktree: { ...baseWorktree, ...closed } });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("does not fire a stale CI-failed alarm when the linked PR is declined", () => {
    const declined = ciFailureLinked(101);
    declined.linked.pr.state = "declined";
    renderHeader({ isCollapsed: true, worktree: { ...baseWorktree, ...declined } });
    expect(screen.queryByTestId("collapsed-alarm-pill")).toBeNull();
  });

  it("caps to exactly one pill when multiple alarms fire (CI wins over auth)", () => {
    const { container } = renderHeader({
      isCollapsed: true,
      worktree: {
        ...baseWorktree,
        fetchAuthFailed: true,
        matchedForgeProviderId: "daintree.github.github",
        behindCount: 5,
        ...ciFailureLinked(101),
      },
    });
    const pills = container.querySelectorAll("[data-testid='collapsed-alarm-pill']");
    expect(pills.length).toBe(1);
    expect(pills[0]!.getAttribute("data-alarm-kind")).toBe("ci-failed");
  });

  it("renders for main worktree rows too (collapsed + failed sign-in)", () => {
    renderHeader({
      isCollapsed: true,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      worktree: {
        ...baseWorktree,
        isMainWorktree: true,
        fetchAuthFailed: true,
        matchedForgeProviderId: "daintree.github.github",
      },
    });
    expect(screen.getByTestId("collapsed-alarm-pill").getAttribute("data-alarm-kind")).toBe(
      "auth-failed"
    );
  });
});

const mockRetryAuthFetch = vi.fn().mockResolvedValue(undefined);

describe("WorktreeHeader token-missing badge behavior", () => {
  beforeEach(() => {
    mockMissingCredential = false;
    vi.mocked(actionService.dispatch).mockClear();
  });

  it("issue badge shows token-missing aria-label when no token configured", () => {
    mockMissingCredential = true;
    renderHeader({
      worktree: { ...baseWorktree, issueNumber: 42, issueTitle: "Test issue" },
      badges: { onOpenIssue: noop },
      isActive: true,
    });

    const issueButton = screen.getByRole("button", {
      name: /Add a forge access token to see issue details/,
    });
    expect(issueButton).toBeDefined();
    // Button stays full-opacity for focus-ring contrast; the icon steps down to a
    // solid token (not its active state color, and not opacity/grayscale dimming).
    // Not `text-muted`: the badge still acts, and muted has no dark contrast floor.
    expect(issueButton.className).not.toContain("opacity-60");
    const issueIcon = issueButton.querySelector("svg");
    expect(issueIcon?.className.baseVal).not.toContain("text-text-muted");
    expect(issueIcon?.className.baseVal).not.toContain("text-pr-open");
    expect(issueIcon?.className.baseVal).not.toContain("grayscale");
    expect(issueIcon?.className.baseVal).not.toContain("opacity-50");
  });

  it("issue badge dispatches settings action on click when no token configured", () => {
    mockMissingCredential = true;
    const onOpenIssue = vi.fn();
    renderHeader({
      worktree: { ...baseWorktree, issueNumber: 42, issueTitle: "Test issue" },
      badges: { onOpenIssue },
      isActive: true,
    });

    const issueButton = screen.getByRole("button", {
      name: /Add a forge access token to see issue details/,
    });
    fireEvent.click(issueButton);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "code-forge", subtab: "daintree.github.github" },
      { source: "user" }
    );
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it("PR badge shows token-missing aria-label when no token configured", () => {
    mockMissingCredential = true;
    renderHeader({
      worktree: { ...baseWorktree, ...prLinked(101), prNumber: 101, prState: "open" },
      badges: { onOpenPR: noop },
      isActive: true,
    });

    const prButton = screen.getByRole("button", {
      name: /Add a forge access token to see PR details/,
    });
    expect(prButton).toBeDefined();
    expect(prButton.className).not.toContain("opacity-60");
    const prIcon = prButton.querySelector("svg");
    // De-emphasised with a SOLID token, not the active PR-state colour and not
    // opacity/grayscale. `text-text-secondary` rather than `text-text-muted`:
    // muted has no dark contrast floor here, and this glyph is the only mark
    // saying a token is missing.
    expect(prIcon?.className.baseVal).toContain("text-text-secondary");
    expect(prIcon?.className.baseVal).not.toContain("text-text-muted");
    expect(prIcon?.className.baseVal).not.toContain("text-pr-open");
    expect(prIcon?.className.baseVal).not.toContain("grayscale");
    expect(prIcon?.className.baseVal).not.toContain("opacity-50");
  });

  it("PR badge dispatches settings action on click when no token configured", () => {
    mockMissingCredential = true;
    const onOpenPR = vi.fn();
    renderHeader({
      worktree: { ...baseWorktree, ...prLinked(101), prNumber: 101, prState: "open" },
      badges: { onOpenPR },
      isActive: true,
    });

    const prButton = screen.getByRole("button", {
      name: /Add a forge access token to see PR details/,
    });
    fireEvent.click(prButton);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "code-forge", subtab: "daintree.github.github" },
      { source: "user" }
    );
    expect(onOpenPR).not.toHaveBeenCalled();
  });

  it("issue badge calls onOpenIssue normally when token is present", () => {
    mockMissingCredential = false;
    const onOpenIssue = vi.fn();
    renderHeader({
      worktree: { ...baseWorktree, issueNumber: 42, issueTitle: "Test issue" },
      badges: { onOpenIssue },
      isActive: true,
    });

    const issueButton = screen.getByRole("button", {
      name: /Open issue #42/,
    });
    fireEvent.click(issueButton);
    expect(actionService.dispatch).not.toHaveBeenCalled();
    expect(onOpenIssue).toHaveBeenCalledOnce();
  });

  it("token-missing badge routes to settings on an inactive card too", () => {
    mockMissingCredential = true;
    renderHeader({
      worktree: { ...baseWorktree, issueNumber: 42, issueTitle: "Test issue" },
      badges: { onOpenIssue: noop },
      isActive: false,
    });

    const issueButton = screen.getByRole("button", {
      name: /Add a forge access token/,
    });
    fireEvent.click(issueButton);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "code-forge", subtab: "daintree.github.github" },
      { source: "user" }
    );
  });
});

describe("WorktreeHeader upstream sync indicator", () => {
  beforeEach(() => {
    mockMissingCredential = false;
    vi.clearAllMocks();
    // The auth-failed sync badge calls window.electron.worktree.retryAuthFetch();
    // stub just that path so the click handler doesn't throw on the bare global.
    vi.stubGlobal("electron", { worktree: { retryAuthFetch: mockRetryAuthFetch } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows ahead/behind counts and renders the indicator", () => {
    // The grid keeps the sync line on the card; the sidebar moves it to Details.
    renderHeader({
      variant: "grid",
      worktree: { ...baseWorktree, aheadCount: 3, behindCount: 1 },
    });
    const indicator = screen.getByTestId("upstream-sync-indicator");
    expect(indicator).toBeDefined();
    expect(indicator.textContent).toContain("↑3");
    expect(indicator.textContent).toContain("↓1");
  });

  it("renders the sign-in affordance when matchedForgeProviderId is set and no linked data (#9982)", () => {
    // Reproduces the exact bug path: fetchAuthFailed + matchedForgeProviderId but no
    // linked data (e.g. the main worktree on develop, or a token-expired
    // worktree). The header's union predicate must still raise the alarm tier
    // and the badge must still render the sign-in branch — the badge used to
    // fall through to null because it only checked the linked-only providerId.
    renderHeader({
      worktree: {
        ...baseWorktree,
        aheadCount: 0,
        behindCount: 0,
        fetchAuthFailed: true,
        matchedForgeProviderId: "daintree.github.github",
      },
    });
    const indicator = screen.getByRole("button", { name: /Git authentication failed/ });
    expect(indicator.getAttribute("data-fetch-auth-failed")).toBe("true");
    expect(indicator.textContent).toContain("Retry");
    // Recovery path must be reachable on the no-linked-data path too — the
    // badge owns the only per-worktree way out of the auth-suspended fetch.
    fireEvent.click(indicator);
    expect(mockRetryAuthFetch).toHaveBeenCalledTimes(1);
    expect(actionService.dispatch).not.toHaveBeenCalled();
  });

  it("falls through to regular count display for non-GitHub auth failures", () => {
    renderHeader({
      worktree: {
        ...baseWorktree,
        aheadCount: 1,
        fetchAuthFailed: true,
        matchedForgeProviderId: null,
      },
    });
    const indicator = screen.getByTestId("upstream-sync-indicator");
    expect(indicator).toBeDefined();
    expect(indicator.getAttribute("data-fetch-auth-failed")).toBeNull();
    expect(indicator.getAttribute("data-fetch-in-flight")).toBeNull();
  });

  it("mounts the badge for base-only drift and labels the branch it drifted from", () => {
    // A worktree branch created without tracking reports no upstream counts at
    // all; if the mount gate ignored base drift the whole line would vanish.
    renderHeader({
      variant: "grid",
      worktree: {
        ...baseWorktree,
        aheadCount: undefined,
        behindCount: undefined,
        baseBranchName: "develop",
        baseAheadCount: 0,
        baseBehindCount: 4,
        baseMatchesUpstream: false,
      },
    });
    const indicator = screen.getByTestId("upstream-sync-indicator");
    expect(indicator.textContent).toContain("Δ develop");
    expect(indicator.textContent).toContain("↓4");
  });

  it("does not mount a row for base counts the badge would decline to draw", () => {
    // The badge needs a base branch name to render base counts. Mounting on
    // the counts alone would leave an empty secondary row behind.
    renderHeader({
      worktree: {
        ...baseWorktree,
        aheadCount: undefined,
        behindCount: undefined,
        baseBranchName: undefined,
        baseAheadCount: 0,
        baseBehindCount: 4,
        baseMatchesUpstream: false,
      },
    });
    expect(screen.queryByTestId("upstream-sync-indicator")).toBeNull();
  });

  it("hides the indicator entirely when there are no counts and no auth failure", () => {
    renderHeader({
      worktree: { ...baseWorktree, aheadCount: 0, behindCount: 0 },
    });
    expect(screen.queryByTestId("upstream-sync-indicator")).toBeNull();
  });

  it("prefers the auth-failed treatment over the network-failed mark", () => {
    // Mutually exclusive at source (RepoFetchCoordinator), but pin the
    // precedence so a regression can't surface both treatments at once.
    renderHeader({
      worktree: {
        ...baseWorktree,
        aheadCount: 1,
        fetchAuthFailed: true,
        fetchNetworkFailed: true,
        matchedForgeProviderId: "daintree.github.github",
        linked: { providerId: "daintree.github.github" },
      },
    });
    const indicator = screen.getByTestId("upstream-sync-indicator");
    expect(indicator.getAttribute("data-fetch-auth-failed")).toBe("true");
    expect(indicator.getAttribute("data-fetch-network-failed")).toBeNull();
    const marks = indicator.querySelectorAll('[data-testid="upstream-sync-status"]');
    expect(Array.from(marks, (m) => m.getAttribute("data-status"))).toEqual(["auth"]);
  });
});

describe("WorktreeHeader blocking-op passive indicator (#10921)", () => {
  // The interactive Continue/Abort recovery row (#10715) was removed: agents run
  // rebases/merges in their own PTY, so a second git process from the card either
  // collides with the live operation or gates on stale (frozen-during-op) status.
  // The card now only surfaces the passive gitStateIndicator badge; the deliberate
  // takeover surface lives in the Review Hub's ConflictPanel.
  it("still renders the passive gitStateIndicator badge for an in-progress operation", () => {
    renderHeader({
      worktree: { ...baseWorktree, repoState: "REBASING" },
      gitStateIndicator: { kind: "rebasing", label: "rebasing", tone: "warning" },
    });
    expect(screen.getByText("rebasing")).toBeDefined();
    // ...and no interactive recovery buttons alongside it.
    expect(screen.queryByRole("button", { name: /^Continue / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Abort / })).toBeNull();
  });
});

describe("WorktreeHeader external indicator", () => {
  const externalPath = "/private/tmp/claude-501/session/scratchpad/bench-baseline";
  const externalWorktree: WorktreeState = {
    ...baseWorktree,
    path: externalPath,
    isExternal: true,
  };

  it("names the worktree's location so 'where' is discoverable, not just 'that'", () => {
    renderHeader({ worktree: externalWorktree });

    const indicator = screen.getByRole("img", { name: /external worktree/i });
    expect(indicator.getAttribute("aria-label")).toContain(externalPath);
  });

  it("stays visible on a collapsed card", () => {
    renderHeader({ worktree: externalWorktree, isCollapsed: true });

    expect(screen.getByRole("img", { name: /external worktree/i })).toBeDefined();
  });

  it("stays visible in the grid variant", () => {
    renderHeader({ worktree: externalWorktree, variant: "grid" });

    expect(screen.getByRole("img", { name: /external worktree/i })).toBeDefined();
  });

  it("is absent for an internal worktree and for unknown classification", () => {
    renderHeader({ worktree: { ...baseWorktree, isExternal: false } });
    expect(screen.queryByRole("img", { name: /external worktree/i })).toBeNull();

    renderHeader({ worktree: { ...baseWorktree, isExternal: undefined } });
    expect(screen.queryByRole("img", { name: /external worktree/i })).toBeNull();
  });
});

describe("WorktreeHeader base relationship row", () => {
  const onBase: WorktreeState = {
    ...baseWorktree,
    baseBranchName: "develop",
    baseAheadCount: 0,
    baseBehindCount: 0,
    worktreeChanges: {
      worktreeId: "test-wt",
      rootPath: "/tmp/test-wt",
      changes: [],
      changedFileCount: 0,
      tracking: null,
    },
  };

  it("mounts the secondary row for a branch on its base with nothing else to report", () => {
    renderHeader({ worktree: onBase, variant: "grid" });
    expect(screen.getByTestId("upstream-sync-base").textContent).toContain("develop");
    expect(screen.getByTestId("upstream-sync-unpushed")).not.toBeNull();
  });

  it("keeps the row unmounted once the branch name it described is gone", () => {
    renderHeader({ worktree: { ...onBase, isDetached: true } });
    expect(screen.queryByTestId("upstream-sync-indicator")).toBeNull();
  });
});

describe("WorktreeHeader collapsed alarm keyboard reach", () => {
  // The card's select button points aria-describedby at
  // `collapsedAlarmDescriptionId(worktree.id)` whenever the row is collapsed;
  // this is the half that proves the header puts something at that id.

  it("describes a collapsed row's alarm under the id the card points at", () => {
    renderHeader({ isCollapsed: true, worktree: { ...baseWorktree, ...ciFailureLinked(101) } });
    const description = document.getElementById(collapsedAlarmDescriptionId(baseWorktree.id));
    expect(description, "no node at the card's aria-describedby target").not.toBeNull();
    expect(description!.textContent).toBe(
      screen.getByTestId("collapsed-alarm-pill").getAttribute("aria-label")
    );
  });

  it("keeps the id resolvable on a collapsed row with nothing to report", () => {
    renderHeader({ isCollapsed: true });
    const description = document.getElementById(collapsedAlarmDescriptionId(baseWorktree.id));
    expect(description).not.toBeNull();
    expect(description!.textContent).toBe("");
  });

  it("opens the alarm tooltip while the card's select button is keyboard-focused", async () => {
    renderHeader({
      isCollapsed: true,
      isKeyboardFocused: true,
      worktree: { ...baseWorktree, ...ciFailureLinked(101) },
    });
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toContain("CI failed");
  });
});

describe("WorktreeHeader external worktree description", () => {
  // The card's select button points aria-describedby at this node whenever the
  // worktree is external; the icon itself is not focusable.
  const external = {
    ...baseWorktree,
    isExternal: true,
    path: "/Volumes/scratch/My Worktrees/helios",
  };

  it("describes an external sidebar row by the icon's own words", () => {
    renderHeader({ worktree: external });
    const node = document.getElementById(worktreeRowDescriptionId(external.id, "external"));
    expect(node, "no node at the select button's external reference").not.toBeNull();
    expect(node!.hidden).toBe(true);
    expect(node!.textContent).toBe(
      screen.getByRole("img", { name: /^External worktree at / }).getAttribute("aria-label")
    );
  });

  it("renders no node in the grid, which has no select button and may share the document", () => {
    renderHeader({ worktree: external, variant: "grid" });
    expect(document.getElementById(worktreeRowDescriptionId(external.id, "external"))).toBeNull();
  });
});

describe("WorktreeHeader — the sync line with no counts and no base", () => {
  // The secondary row used to mount only for a title, a PR, drift or a base,
  // so every mark the sync line carries on its own — a failed fetch, a
  // missing upstream — was cut off above it on a card that had none of those.
  it("shows a failed fetch", () => {
    renderHeader({ worktree: { ...baseWorktree, aheadCount: 0, fetchNetworkFailed: true } });
    expect(screen.getByTestId("upstream-sync-status").getAttribute("data-status")).toBe(
      "unreachable"
    );
  });
});

describe("WorktreeHeader custom title (#13409)", () => {
  const prWorktree = {
    ...baseWorktree,
    sourcePrNumber: 314,
    linked: {
      providerId: "github",
      pr: {
        ref: { providerId: "github", owner: "o", repo: "r", number: 314, rawData: null },
        title: "Fix flaky terminal search",
        url: "https://github.com/o/r/pull/314",
        state: "open",
      },
    },
    issueNumber: 99,
    issueTitle: "Terminal search flakes",
  } as WorktreeState;

  it("leads with the title and moves an issue headline, with its title, above the branch", () => {
    const { container } = renderHeader({
      worktree: { ...baseWorktree, issueNumber: 100, issueTitle: "Fix the thing" },
      branchLabel: "feature/fix-the-thing",
      customTitle: "Hotfix",
      badges: { onOpenIssue: noop },
    });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe("Hotfix");
    const issueButtons = container.querySelectorAll('button[aria-label*="Open issue"]');
    expect(issueButtons.length).toBe(1);
    expect(issueButtons[0]!.getAttribute("aria-label")).toBe("Open issue #100: Fix the thing");
    expect(screen.getByText("feature/fix-the-thing")).toBeDefined();
  });

  it("keeps PR provenance from sourcePrNumber: the PR moves down with its title, then the issue", () => {
    const { container } = renderHeader({
      worktree: prWorktree,
      customTitle: "Release prep",
      badges: { onOpenPR: noop, onOpenIssue: noop },
    });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe("Release prep");
    const prButtons = container.querySelectorAll('button[aria-label*="pull request"]');
    expect(prButtons.length).toBe(1);
    expect(prButtons[0]!.getAttribute("aria-label")).toBe(
      "Open open pull request #314: Fix flaky terminal search"
    );
    expect(screen.getByText("Fix flaky terminal search")).toBeDefined();
    const issueButton = screen.getByRole("button", {
      name: "Open issue #99: Terminal search flakes",
    });
    // The displaced PR comes first, as the headline it replaced.
    expect(
      prButtons[0]!.compareDocumentPosition(issueButton) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("keeps a displaced PR badge's click action", () => {
    const onOpenPR = vi.fn();
    renderHeader({
      worktree: prWorktree,
      isActive: true,
      customTitle: "Release prep",
      badges: { onOpenPR, onOpenIssue: noop },
    });

    fireEvent.click(screen.getByRole("button", { name: /pull request #314/ }));
    expect(onOpenPR).toHaveBeenCalledTimes(1);
  });

  it("puts the branch under a title on a branch-only worktree", () => {
    renderHeader({ branchLabel: "feature/test", customTitle: "Spike" });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe("Spike");
    expect(screen.getByText("feature/test")).toBeDefined();
  });

  it("replaces the project name on main but keeps main's branch row", () => {
    renderHeader({
      worktree: { ...baseWorktree, isMainWorktree: true, name: "daintree-app", branch: "main" },
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
      customTitle: "Integration",
    });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe("Integration");
    expect(screen.queryByTestId("primary-worktree-project-name")).toBeNull();
    expect(screen.getByText("main")).toBeDefined();
  });

  it("shows only the title when collapsed", () => {
    const { container } = renderHeader({
      worktree: prWorktree,
      isCollapsed: true,
      customTitle: "Release prep",
      badges: { onOpenPR: noop, onOpenIssue: noop },
    });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe("Release prep");
    expect(container.querySelectorAll('button[aria-label*="pull request"]').length).toBe(0);
    expect(container.querySelectorAll('button[aria-label*="Open issue"]').length).toBe(0);
  });
});

describe("WorktreeHeader quiet git detail (#13777)", () => {
  const issueWorktree: WorktreeState = {
    ...baseWorktree,
    issueNumber: 2907,
    issueTitle: "Add terminal recipe editor coverage",
    baseBranchName: "develop",
    aheadCount: 1,
    behindCount: 0,
    ...prLinked(55),
  };

  function openHeadlineTooltip() {
    fireEvent.focus(screen.getByTestId("worktree-custom-title"));
    return screen.getByTestId("worktree-custom-title-tooltip").textContent ?? "";
  }

  it("keeps the issue title as the headline, without the issue mark or its button", () => {
    renderHeader({ worktree: issueWorktree, quietGit: true, badges: { onOpenIssue: noop } });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe(
      "Add terminal recipe editor coverage"
    );
    expect(screen.queryByRole("button", { name: /Open issue/ })).toBeNull();
    expect(screen.queryByText("feature/test")).toBeNull();
  });

  it("names the issue and branch the headline stopped drawing in its tooltip", () => {
    renderHeader({ worktree: issueWorktree, quietGit: true });

    const tooltip = openHeadlineTooltip();
    expect(tooltip).toContain("Issue #2907");
    expect(tooltip).toContain("feature/test");
  });

  it("drops an at-rest PR and the in-sync line from the stack under the headline", () => {
    renderHeader({ worktree: issueWorktree, quietGit: true, badges: { onOpenPR: noop } });

    expect(screen.queryByRole("button", { name: /pull request #55/ })).toBeNull();
    expect(screen.queryByText("develop")).toBeNull();
  });

  function originatedFrom(
    pr: Partial<NonNullable<NonNullable<WorktreeState["linked"]>["pr"]>>
  ): WorktreeState {
    const { linked } = prLinked(314);
    return {
      ...baseWorktree,
      sourcePrNumber: 314,
      linked: { ...linked, pr: { ...linked.pr, title: "Fix flaky terminal search", ...pr } },
    };
  }

  it("quiets a PR headline that has nothing to warn about", () => {
    renderHeader({ worktree: originatedFrom({}), quietGit: true, badges: { onOpenPR: noop } });

    expect(screen.getByTestId("worktree-custom-title").textContent).toBe(
      "Fix flaky terminal search"
    );
    expect(screen.queryByRole("button", { name: /pull request #314/ })).toBeNull();
  });

  it("keeps a failing PR headline as the badge, once", () => {
    renderHeader({
      worktree: originatedFrom({
        ciStatus: { state: "failure", total: 2, passed: 1, failed: 1, pending: 0, rawData: null },
      }),
      quietGit: true,
      badges: { onOpenPR: noop },
    });

    expect(screen.queryByTestId("worktree-custom-title")).toBeNull();
    expect(screen.getAllByRole("button", { name: /pull request #314/ })).toHaveLength(1);
  });

  it("keeps the badge on a collapsed card whose head moved under an armed merge", () => {
    // The collapsed alarm pill has no word for this, so the headline is the
    // only place the warning can be.
    renderHeader({
      worktree: originatedFrom({
        mergeIntent: { kind: "auto-merge", method: null, enabledAt: null },
        headMovedWhileArmed: true,
      }),
      isCollapsed: true,
      quietGit: true,
      badges: { onOpenPR: noop },
    });

    expect(screen.queryByTestId("worktree-custom-title")).toBeNull();
    expect(screen.getByTestId("pr-badge-merge-intent")).not.toBeNull();
  });

  it("leaves conflicts and other repository state in the title row", () => {
    renderHeader({
      worktree: issueWorktree,
      quietGit: true,
      gitStateIndicator: { kind: "merging", label: "Merging", tone: "warning" },
    });

    expect(screen.getByText("Merging")).not.toBeNull();
  });

  it("keeps the main card's agent counts but moves its branch into the name's tooltip", () => {
    renderHeader({
      worktree: { ...baseWorktree, isMainWorktree: true, name: "daintree-app", branch: "main" },
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
      aggregateCounts: { worktrees: 3, working: 1, waiting: 0, finished: 0 },
      quietGit: true,
    });

    expect(screen.queryByTestId("aggregate-worktree-row")).not.toBeNull();
    expect(screen.getByTestId("main-worktree-meta-row").textContent).not.toContain("main");
    expect(openHeadlineTooltip()).toContain("main");
  });
});

describe("WorktreeHeader main named by its project (#18533)", () => {
  const mainWorktree: WorktreeState = {
    ...baseWorktree,
    isMainWorktree: true,
    name: "my-app-v2",
    branch: "main",
  };
  const project = { name: "My App", emoji: "📱" };

  it("draws the project's emoji in the sprout's place, hidden from a screen reader", () => {
    const { container } = renderHeader({
      worktree: mainWorktree,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
      project,
    });
    const emoji = screen.getByTestId("main-worktree-project-emoji");
    expect(emoji.textContent).toBe("📱");
    expect(emoji.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("svg.lucide-sprout")).toBeNull();
    expect(screen.getByTestId("primary-worktree-project-name").textContent).toBe("My App");
  });

  it("keeps the sprout and the folder until the project is known", () => {
    const { container } = renderHeader({
      worktree: mainWorktree,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
    });
    expect(screen.queryByTestId("main-worktree-project-emoji")).toBeNull();
    expect(container.querySelector("svg.lucide-sprout")).not.toBeNull();
    expect(screen.getByTestId("primary-worktree-project-name").textContent).toBe("my-app-v2");
  });

  it.each([
    ["detached", { isDetached: true }],
    ["branchless", { branch: undefined }],
  ])("names a %s main by the project", (_, overrides) => {
    renderHeader({
      worktree: { ...mainWorktree, ...overrides },
      isMainWorktree: true,
      isMainOnStandardBranch: false,
      branchLabel: "my-app-v2",
      project,
    });
    expect(screen.getByTestId("primary-worktree-project-name").textContent).toBe("My App");
  });

  it("changes only the icon when main is on another branch", () => {
    renderHeader({
      worktree: { ...mainWorktree, branch: "feature/test" },
      isMainWorktree: true,
      isMainOnStandardBranch: false,
      branchLabel: "feature/test",
      project,
    });
    expect(screen.getByTestId("main-worktree-project-emoji")).toBeDefined();
    expect(screen.queryByTestId("primary-worktree-project-name")).toBeNull();
    expect(screen.getByText("test")).toBeDefined();
  });

  it("keeps a custom title in the headline", () => {
    renderHeader({
      worktree: mainWorktree,
      isMainWorktree: true,
      isMainOnStandardBranch: true,
      branchLabel: "main",
      customTitle: "Release train",
      project,
    });
    expect(screen.getByTestId("worktree-custom-title").textContent).toBe("Release train");
    expect(screen.getByTestId("main-worktree-project-emoji")).toBeDefined();
  });

  it("draws no project emoji on another worktree's card", () => {
    renderHeader({ project });
    expect(screen.queryByTestId("main-worktree-project-emoji")).toBeNull();
  });
});
