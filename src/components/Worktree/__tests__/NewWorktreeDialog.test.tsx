/**
 * @vitest-environment jsdom
 */
import { ClientAppError } from "@/utils/clientAppError";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act, fireEvent, within } from "@testing-library/react";
import { useState } from "react";
import type { BranchInfo } from "@/types/electron";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";
import { UI_SKELETON_FLOOR_MS, UI_SKELETON_GATE_MS } from "@/lib/animationUtils";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);

const mockDispatch = vi.fn();
/** The form's draft for another host, as the placement row would ask for it. */
/** Lets a test keep the dialog's children mounted while closed, as AppDialog's exit does. */
const dialogMock = vi.hoisted(() => ({ keepChildrenWhenClosed: false }));
const placement = vi.hoisted(() => ({
  getDraft: null as null | (() => unknown),
  onCommitChange: null as null | ((commit: unknown) => void),
  onCloudChange: null as null | ((commit: unknown) => void),
}));
const startCloudWorktreePlacement = vi.hoisted(() => vi.fn(async () => "feature-test"));

vi.mock("@/components/Hosts/Overview/LazyHostOverviewParts", () => ({
  LazyWorktreePlacementRow: (props: {
    getDraft: () => unknown;
    onCommitChange?: (commit: unknown) => void;
    onCloudChange?: (commit: unknown) => void;
  }) => {
    placement.getDraft = props.getDraft;
    placement.onCommitChange = props.onCommitChange ?? null;
    placement.onCloudChange = props.onCloudChange ?? null;
    return null;
  },
}));
vi.mock("@/components/Hosts/cloudWorktreePlacement", () => ({ startCloudWorktreePlacement }));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: (...args: unknown[]) => mockDispatch(...args),
  },
}));

/** Whether this window can open a resource's box as a host, and the handoff Create starts. */
const machineHandoff = vi.hoisted(() => ({ offered: false, open: vi.fn() }));
vi.mock("@/components/Hosts/resourceHostHandoff", () => ({
  canOfferResourceBoxHandoff: () => machineHandoff.offered,
}));
vi.mock("@/components/Worktree/openCreatedWorktreeOnMachine", () => ({
  openCreatedWorktreeOnMachine: (...args: unknown[]) => machineHandoff.open(...args),
}));

const mockGetAvailableBranch = vi.fn();
const mockGetDefaultPath = vi.fn();
const mockListBranches = vi.fn();
const mockFetchPRBranch = vi.fn();
const mockGetRecentBranches = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockAssignIssue = vi.fn();
const mockUnassignIssue = vi.fn();
const mockGetIssue = vi.fn();
const mockListIssueComments = vi.fn();

const mockAgentSettingsGet = vi.fn().mockResolvedValue({ agents: {} });
vi.mock("@/clients", () => ({
  worktreeClient: {
    getAvailableBranch: (...args: unknown[]) => mockGetAvailableBranch(...args),
    getDefaultPath: (...args: unknown[]) => mockGetDefaultPath(...args),
    listBranches: (...args: unknown[]) => mockListBranches(...args),
    fetchPRBranch: (...args: unknown[]) => mockFetchPRBranch(...args),
    getRecentBranches: (...args: unknown[]) => mockGetRecentBranches(...args),
    hasResourceConfig: vi.fn().mockResolvedValue({ hasConfig: false }),
  },
  forgeClient: {
    getCurrentUser: (...args: unknown[]) => mockGetCurrentUser(...args),
    assignIssue: (...args: unknown[]) => mockAssignIssue(...args),
    unassignIssue: (...args: unknown[]) => mockUnassignIssue(...args),
    getIssue: (...args: unknown[]) => mockGetIssue(...args),
    listIssueComments: (...args: unknown[]) => mockListIssueComments(...args),
  },
  agentSettingsClient: {
    get: (...args: unknown[]) => mockAgentSettingsGet(...args),
  },
}));

vi.mock("@/clients/systemClient", () => ({
  systemClient: {
    openExternal: vi.fn(),
    getTmpDir: vi.fn().mockResolvedValue("/tmp"),
  },
}));

// Cloned layouts start the executable this view's CLI detection resolves, which
// these tests don't load: the registry command stands.
vi.mock("@/utils/agentLaunchCommand", () => ({
  resolveCurrentAgentLaunchBaseCommand: vi.fn(async () => undefined),
  getCurrentLaunchCliDetail: vi.fn(async () => undefined),
  resolveAgentLaunchBaseCommand: vi.fn((registryCommand: string) => registryCommand),
  rebaseToCurrentAgentLaunch: vi.fn(async (command: string) => command),
}));

vi.mock("@/config/agents", () => ({
  getAgentConfig: (id: string) =>
    id === "claude"
      ? { command: "claude", name: "Claude", tooltip: "", color: "#000", iconId: "agent" }
      : undefined,
  isRegisteredAgent: (id: string) => id === "claude",
}));

const mockAddTerminal = vi.fn().mockResolvedValue("new-terminal-id");
vi.mock("@/store/panelStore", () => {
  const panelState = () => ({ addPanel: mockAddTerminal, panelsById: {}, panelIds: [] });
  return {
    usePanelStore: Object.assign(
      (selector?: (s: ReturnType<typeof panelState>) => unknown) =>
        selector ? selector(panelState()) : panelState(),
      {
        getState: panelState,
        subscribe: () => () => {},
      }
    ),
  };
});

const mockGenerateRecipeFromActiveTerminals = vi.fn().mockReturnValue([]);
const recipeFixtures = vi.hoisted(() => ({
  recipes: [] as { id: string; name: string; terminals: { type: string }[] }[],
}));
vi.mock("@/store/recipeStore", () => {
  const recipeState = {
    get recipes() {
      return recipeFixtures.recipes;
    },
    runRecipeWithResults: vi.fn(),
  };
  return {
    useRecipeStore: Object.assign(
      (selector?: (s: typeof recipeState) => unknown) =>
        selector ? selector(recipeState) : recipeState,
      {
        getState: () => ({
          runRecipeWithResults: vi.fn(),
          getRecipeById: () => null,
          generateRecipeFromActiveTerminals: mockGenerateRecipeFromActiveTerminals,
        }),
      }
    ),
  };
});

let mockAssignWorktreeToSelf = false;
const issuePromptPreference = vi.hoisted(() => ({ include: false }));
const mockSetIncludeIssueInFirstPrompt = vi.hoisted(() => vi.fn());
vi.mock("@/store/preferencesStore", () => ({
  usePreferencesStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      assignWorktreeToSelf: mockAssignWorktreeToSelf,
      setAssignWorktreeToSelf: vi.fn(),
      includeIssueInFirstPrompt: issuePromptPreference.include,
      setIncludeIssueInFirstPrompt: mockSetIncludeIssueInFirstPrompt,
      lastSelectedWorktreeRecipeIdByProject: firstAgentFixtures.lastRecipeByProject,
      setLastSelectedWorktreeRecipeIdByProject: mockSetLastRecipe,
      lastSelectedWorktreeAgentIdByProject: firstAgentFixtures.lastAgentByProject,
      setLastSelectedWorktreeAgentIdByProject: mockSetLastAgent,
      lastSelectedIssueWorktreeRecipeIdByProject: firstAgentFixtures.lastIssueRecipeByProject,
      setLastSelectedIssueWorktreeRecipeIdByProject: mockSetLastIssueRecipe,
      lastSelectedIssueWorktreeAgentIdByProject: firstAgentFixtures.lastIssueAgentByProject,
      setLastSelectedIssueWorktreeAgentIdByProject: mockSetLastIssueAgent,
    }),
}));

const firstAgentFixtures = vi.hoisted(() => ({
  lastAgentByProject: {} as Record<string, string | null>,
  lastRecipeByProject: {} as Record<string, string | null>,
  lastIssueAgentByProject: {} as Record<string, string | null>,
  lastIssueRecipeByProject: {} as Record<string, string | null>,
  options: [{ id: "claude", name: "Claude", iconId: "claude" }] as {
    id: string;
    name: string;
    iconId: string;
  }[],
}));
const mockSetLastAgent = vi.hoisted(() => vi.fn());
const mockSetLastRecipe = vi.hoisted(() => vi.fn());
const mockSetLastIssueAgent = vi.hoisted(() => vi.fn());
const mockSetLastIssueRecipe = vi.hoisted(() => vi.fn());
vi.mock("@/components/Worktree/hooks/useFirstAgentOptions", () => ({
  useFirstAgentOptions: () => firstAgentFixtures.options,
}));
// The real picker is a Popover listbox; the mocked Popover always renders its
// content, which would leak agent rows into the branch pickers' option queries.
vi.mock("@/components/Worktree/views/AgentPickerPopover", () => ({
  AgentPickerPopover: ({
    agents,
    selectedAgentId,
    onSelectAgent,
    disabled,
  }: {
    agents: { id: string; name: string }[];
    selectedAgentId: string | null;
    onSelectAgent: (id: string | null) => void;
    disabled?: boolean;
  }) => (
    <div
      data-testid="first-agent-picker"
      data-selected={selectedAgentId ?? ""}
      data-disabled={disabled ? "true" : undefined}
    >
      {agents.map((a) => (
        <button
          key={a.id}
          data-testid={`pick-agent-${a.id}`}
          disabled={disabled}
          onClick={() => onSelectAgent(a.id)}
        >
          {a.name}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ currentProject: { id: "test-project", path: "/test/root" } }),
}));

const mockWorktreeDataMap = new Map();
mockWorktreeDataMap.set("main-wt", {
  id: "main-wt",
  worktreeId: "main-wt",
  name: "main",
  branch: "main",
  path: "/test/root",
  isMainWorktree: true,
});

// Links only issues an issues provider stamped; the dialog under test never
// sees one, and the real helper would pull in the whole view store.
vi.mock("@/utils/linkProviderIssue", () => ({ linkProviderIssue: vi.fn() }));

vi.mock("@/hooks/useWorktreeStore", () => ({
  useWorktreeStore: (selector: (s: { worktrees: Map<string, unknown> }) => unknown) =>
    selector({ worktrees: mockWorktreeDataMap }),
}));

const mockSetPendingWorktree = vi.fn();
const mockSelectWorktree = vi.fn();
const mockAddPendingCreation = vi.fn();
const mockFailPendingCreation = vi.fn();
const mockResolvePendingCreation = vi.fn();
vi.mock("@/store/worktreeStore", () => {
  const selectionState = () => ({
    setPendingWorktree: mockSetPendingWorktree,
    selectWorktree: mockSelectWorktree,
    addPendingCreation: mockAddPendingCreation,
    failPendingCreation: mockFailPendingCreation,
    resolvePendingCreation: mockResolvePendingCreation,
    activeWorktreeId: null,
  });
  return {
    useWorktreeSelectionStore: Object.assign(
      (selector?: (s: ReturnType<typeof selectionState>) => unknown) =>
        selector ? selector(selectionState()) : selectionState(),
      { getState: selectionState }
    ),
  };
});

const recipePickerCalls = vi.hoisted(() => ({
  last: null as {
    startingLayoutRecipes: unknown[];
    defaultRecipeId: string | undefined;
    lastSelectedWorktreeRecipeId?: string | null;
    setLastSelectedWorktreeRecipeIdByProject?: unknown;
  } | null,
  selected: null as { id: string; name: string; terminals: { type: string }[] } | null,
}));
// Only `useRecipePicker` is stubbed — `resolveEligibleDefaultRecipeId` stays
// real so the default-eligibility tests exercise the shipping logic rather than
// a copy of it. The module imports nothing but React, so pulling it in is safe.
vi.mock("@/components/Worktree/hooks/useRecipePicker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/Worktree/hooks/useRecipePicker")>()),
  useRecipePicker: (args: {
    startingLayoutRecipes: unknown[];
    defaultRecipeId: string | undefined;
  }) => {
    recipePickerCalls.last = args;
    return {
      selectedRecipeId: recipePickerCalls.selected?.id ?? null,
      // Stands in for the hook's state: a pick also dispatches its touched
      // flag, and the re-render that follows reads the new selection.
      setSelectedRecipeId: (id: string | null) => {
        recipePickerCalls.selected = recipeFixtures.recipes.find((r) => r.id === id) ?? null;
      },
      recipePickerOpen: false,
      setRecipePickerOpen: vi.fn(),
      recipeSelectionTouchedRef: { current: false },
      selectedRecipe: recipePickerCalls.selected ?? null,
    };
  },
}));

const projectSettingsFixture = vi.hoisted(() => ({
  value: null as {
    defaultWorktreeRecipeId?: string;
    resourceEnvironments?: Record<string, object>;
  } | null,
  /** What the hook lists in place of Project settings' none: a settings file's, read by the host. */
  hostEnvironments: undefined as Record<string, object> | undefined,
  environmentsLoaded: true,
}));
vi.mock("@/components/Worktree/hooks/useNewWorktreeProjectSettings", () => ({
  useNewWorktreeProjectSettings: () => ({
    projectSettings: projectSettingsFixture.value,
    configuredBranchPrefix: "",
    resourceEnvironments:
      projectSettingsFixture.value?.resourceEnvironments ?? projectSettingsFixture.hostEnvironments,
    environmentsLoaded: projectSettingsFixture.environmentsLoaded,
  }),
}));

vi.mock("@/components/ui/AppDialog", () => {
  const Dialog = ({
    children,
    isOpen,
    initialFocus,
  }: {
    children: React.ReactNode;
    isOpen: boolean;
    onClose?: () => void;
    onBeforeClose?: () => boolean;
    size?: string;
    dismissible?: boolean;
    initialFocus?: string;
    "data-testid"?: string;
  }) =>
    isOpen || dialogMock.keepChildrenWhenClosed ? (
      <div data-testid="new-worktree-dialog" data-initial-focus={initialFocus}>
        {children}
      </div>
    ) : null;
  Dialog.Header = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  Dialog.Title = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  Dialog.CloseButton = () => <button aria-label="Close" />;
  Dialog.Body = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  Dialog.Description = ({ children }: { children: React.ReactNode }) => <p>{children}</p>;
  type FooterAction = { label: string; onClick: () => void };
  Dialog.Footer = ({
    children,
    hint,
    primaryAction,
    secondaryAction,
  }: {
    children?: React.ReactNode;
    hint?: React.ReactNode;
    primaryAction?: FooterAction;
    secondaryAction?: FooterAction;
  }) => (
    <div>
      {hint}
      {children}
      {secondaryAction && (
        <button onClick={secondaryAction.onClick}>{secondaryAction.label}</button>
      )}
      {primaryAction && <button onClick={primaryAction.onClick}>{primaryAction.label}</button>}
    </div>
  );
  return { AppDialog: Dialog };
});

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
    "data-testid"?: string;
  }) => {
    const { variant: _v, size: _s, ...htmlProps } = props as Record<string, unknown>;
    return (
      <button {...(htmlProps as React.ButtonHTMLAttributes<HTMLButtonElement>)}>{children}</button>
    );
  },
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({
    children,
    open,
  }: {
    children: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) => <div data-popover-open={open}>{children}</div>,
  PopoverTrigger: ({ children }: { children: React.ReactNode; asChild?: boolean }) => (
    <>{children}</>
  ),
  PopoverAnchor: ({ children }: { children: React.ReactNode; asChild?: boolean }) => (
    <>{children}</>
  ),
  PopoverContent: ({
    children,
  }: {
    children: React.ReactNode;
    className?: string;
    align?: string;
    onEscapeKeyDown?: (e: Event) => void;
    onOpenAutoFocus?: (e: Event) => void;
  }) => <div>{children}</div>,
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/ui/Spinner", () => ({
  Spinner: () => <span data-testid="spinner" />,
}));

vi.mock("@/registry/builtinRendererRegistry", () => ({
  getBuiltinView: () => () => <div data-testid="issue-selector" />,
  useBuiltinView: () => () => <div data-testid="issue-selector" />,
  registerBuiltinView: vi.fn(),
  unregisterBuiltinView: vi.fn(),
}));

vi.mock("@/lib/utils", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}));

const mockNotify = vi.hoisted(() =>
  vi.fn<(payload: { title?: string; actions?: { label: string; onClick: () => void }[] }) => void>()
);
vi.mock("@/lib/notify", () => ({
  notify: mockNotify,
}));

vi.mock("./worktreeCreationErrors", async () => {
  return {
    mapCreationError: (msg: string) => ({
      friendly: msg,
      raw: msg,
      recovery: null,
    }),
  };
});

vi.mock("@/components/Worktree/worktreeCreationErrors", () => ({
  mapCreationError: (msg: string) => ({
    friendly: msg,
    raw: msg,
    recovery: null,
  }),
}));

// jsdom doesn't support scrollIntoView
Element.prototype.scrollIntoView = vi.fn();

import { NewWorktreeDialog, clearBranchListCache } from "../NewWorktreeDialog";
import { CLONE_LAYOUT_ID } from "../hooks/useRecipePicker";
import { useRecipeStore } from "@/store/recipeStore";
import {
  buildCacheKey,
  setCache,
  getCache,
  getGeneration,
  _resetForTests as resetForgeResourceCache,
} from "@/lib/forgeResourceCache";
import type { Issue } from "@shared/types/forge";
import type { PendingCreationDraft } from "@/store/worktreeStore";
import { linkProviderIssue } from "@/utils/linkProviderIssue";

beforeEach(() => {
  clearBranchListCache();
});

const TEST_BRANCHES: BranchInfo[] = [
  { name: "main", current: true, commit: "abc123" },
  { name: "develop", current: false, commit: "def456" },
  { name: "feature/existing-work", current: false, commit: "ghi789" },
  { name: "bugfix/old-fix", current: false, commit: "jkl012" },
  { name: "origin/main", current: false, commit: "abc123", remote: "origin" },
  { name: "origin/develop", current: false, commit: "def456", remote: "origin" },
];

async function advanceTimersGradually(totalMs: number, stepMs = 100) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(stepMs);
    });
  }
}

/** A failed creation's request, as the sidebar's Retry hands it back. */
function retryDraft(overrides: Partial<PendingCreationDraft> = {}): PendingCreationDraft {
  return { path: "/test/root-worktrees/feature/test", branch: "feature/test", ...overrides };
}

function renderDialog(props: Partial<React.ComponentProps<typeof NewWorktreeDialog>> = {}) {
  return render(
    <NewWorktreeDialog isOpen={true} onClose={vi.fn()} rootPath="/test/root" {...props} />
  );
}

describe("NewWorktreeDialog — existing branch mode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/test" },
    });
    // Default: no authenticated viewer. Existing-branch tests don't exercise
    // self-assignment, and the render effect awaiting an unresolved promise
    // keeps `canAssignIssue` false without leaking toasts/state.
    mockGetCurrentUser.mockResolvedValue(null);
    mockAssignIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  it("does not show mode toggle in PR checkout mode", async () => {
    renderDialog({
      initialPR: {
        number: 42,
        title: "Test PR",
        body: "",
        headRef: "feature/test",
        baseRef: "main",
        state: "open",
        rawState: "OPEN",
        url: "https://github.com/test/repo/pull/42",
        author: { login: "user", avatarUrl: "", rawData: null },
        isDraft: false,
        merged: false,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      },
    });
    await advanceTimersGradually(500);

    expect(screen.queryByRole("radio", { name: /existing branch/i })).toBeNull();

    // The PR number and its title are ranked by weight and colour. Only the
    // visible pair loses the dash — the tooltip keeps it, since a screen reader
    // speaks it fine.
    const number = screen.getByText("#42");
    const title = screen.getByText("Test PR");
    expect(title.previousSibling).toBe(number);
    expect(title.textContent).toMatch(/^\s/);
  });

  it("shows existing branch picker when mode is toggled to existing", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const existingBtn = screen.getByRole("radio", { name: /existing branch/i });
    await act(async () => {
      fireEvent.click(existingBtn);
    });

    expect(screen.getByTestId("existing-branch-picker")).toBeDefined();
    expect(screen.queryByTestId("branch-name-input")).toBeNull();
  });

  it("filters existing branches to local only, excluding in-use", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
    });

    // The picker should list local branches: develop, feature/existing-work, bugfix/old-fix
    // "main" is excluded because it's in mockWorktreeDataMap (in use by main-wt)
    // Remote branches (origin/*) are excluded
    const options = screen.getAllByRole("option");
    const names = options.map((el) => el.textContent);
    expect(names).toContain("develop");
    expect(names).toContain("feature/existing-work");
    expect(names).toContain("bugfix/old-fix");
    expect(names).not.toContain("main");
    expect(names).not.toContain("origin/main");
    expect(names).not.toContain("origin/develop");
  });

  it("dispatches useExistingBranch: true when creating with existing branch", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    // Switch to existing mode
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
    });

    // Select a branch
    const branchOption = screen
      .getAllByRole("option")
      .find((el) => el.textContent === "feature/existing-work");
    expect(branchOption).toBeDefined();
    await act(async () => {
      fireEvent.click(branchOption!);
    });

    // Wait for path generation debounce
    await advanceTimersGradually(500);

    // Click Create
    const createButton = screen.getByTestId("create-worktree-button");
    await act(async () => {
      fireEvent.click(createButton);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "worktree.create",
      {
        rootPath: "/test/root",
        options: {
          baseBranch: "feature/existing-work",
          newBranch: "feature/existing-work",
          path: expect.stringContaining("feature/existing-work"),
          fromRemote: false,
          useExistingBranch: true,
          provisionResource: undefined,
          worktreeMode: "local",
        },
      },
      { source: "user" }
    );

    // The action resolves to an object, not a bare id: read `worktreeId` off it
    // or the selection store pends and selects the whole result.
    expect(mockSetPendingWorktree).toHaveBeenCalledWith("new-wt-id");
    expect(mockSelectWorktree).toHaveBeenCalledWith("new-wt-id");
  });

  it("does not call getAvailableBranch in existing mode", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    mockGetAvailableBranch.mockClear();

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
    });

    // Select a branch
    const branchOption = screen
      .getAllByRole("option")
      .find((el) => el.textContent === "feature/existing-work");
    await act(async () => {
      fireEvent.click(branchOption!);
    });

    await advanceTimersGradually(500);

    expect(mockGetAvailableBranch).not.toHaveBeenCalled();
    expect(mockGetDefaultPath).toHaveBeenCalledWith("/test/root", "feature/existing-work");
  });

  // The existing-branch field used to filter with a plain `includes()` and had no
  // key handling at all, one radio toggle away from a fully navigable picker.
  describe("existing-branch search and keyboard parity", () => {
    async function enterExistingMode() {
      renderDialog();
      await advanceTimersGradually(500);
      await act(async () => {
        fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
      });
    }

    function existingSearch(): HTMLElement {
      return screen.getByLabelText("Search existing branches");
    }

    function optionNames(): string[] {
      return screen.getAllByRole("option").map((el) => el.textContent ?? "");
    }

    async function type(value: string) {
      await act(async () => {
        fireEvent.change(existingSearch(), { target: { value } });
      });
    }

    it("narrows on a single character instead of emptying the list", async () => {
      await enterExistingMode();

      await type("b");

      // Candidates are develop, feature/existing-work, bugfix/old-fix.
      expect(optionNames()).toContain("bugfix/old-fix");
      expect(optionNames()).not.toContain("develop");
    });

    it("narrows on a multi-token query", async () => {
      await enterExistingMode();

      await type("exist work");

      expect(optionNames()).toEqual(["feature/existing-work"]);
    });

    it("selects with arrow keys and Enter", async () => {
      await enterExistingMode();
      expect(optionNames()[0]).toBe("develop");

      await act(async () => {
        fireEvent.keyDown(existingSearch(), { key: "ArrowDown" });
      });
      await act(async () => {
        fireEvent.keyDown(existingSearch(), { key: "Enter" });
      });

      expect(screen.getByTestId("existing-branch-picker").textContent).toContain(
        "feature/existing-work"
      );
    });

    it("moves one cursor that the active descendant follows", async () => {
      await enterExistingMode();

      await act(async () => {
        fireEvent.keyDown(existingSearch(), { key: "ArrowDown" });
      });

      const cursor = screen
        .getAllByRole("option")
        .filter((el) => el.getAttribute("aria-selected") === "true");
      expect(cursor).toHaveLength(1);
      expect(existingSearch().getAttribute("aria-activedescendant")).toBe(cursor[0]!.id);
    });

    it("drops a typed query when the mode toggles away and back", async () => {
      // Deliberately does NOT select a row first: selecting closes the picker,
      // which clears the query on its own, so the assertion would hold even if
      // the mode change reset nothing.
      await enterExistingMode();

      await type("bugfix");
      expect(optionNames()).toEqual(["bugfix/old-fix"]);

      await act(async () => {
        fireEvent.click(screen.getByRole("radio", { name: /new branch/i }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
      });

      expect((existingSearch() as HTMLInputElement).value).toBe("");
      expect(optionNames()).toContain("develop");
    });

    it("drops the chosen branch when the mode toggles away and back", async () => {
      await enterExistingMode();

      await type("bugfix");
      await act(async () => {
        fireEvent.click(screen.getAllByRole("option")[0]!);
      });
      expect(screen.getByTestId("existing-branch-picker").textContent).toContain("bugfix/old-fix");

      await act(async () => {
        fireEvent.click(screen.getByRole("radio", { name: /new branch/i }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
      });

      expect(screen.getByTestId("existing-branch-picker").textContent).toContain(
        "Select a local branch"
      );
    });
  });

  it("hides from-remote checkbox in existing mode", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    expect(screen.getByLabelText(/create from remote branch/i)).toBeDefined();

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
    });

    expect(screen.queryByLabelText(/create from remote branch/i)).toBeNull();
  });

  it("keeps Create available with no existing branch and names the missing pick under the field", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
    });

    const createButton = screen.getByTestId("create-worktree-button");
    expect(createButton.getAttribute("aria-disabled")).toBeNull();

    await act(async () => {
      fireEvent.click(createButton);
    });

    const picker = screen.getByTestId("existing-branch-picker");
    expect(picker.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("validation-error")?.textContent).toContain(
      "Please select a branch"
    );
    expect(document.activeElement).toBe(picker);
  });
});

describe("NewWorktreeDialog — pending creation wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockAssignIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  it("registers a pending creation and closes the dialog before the IPC resolves", async () => {
    // Hold the dispatch promise unresolved so we can assert the synchronous
    // close + placeholder seeding happen first.
    let resolveDispatch: ((value: unknown) => void) | undefined;
    mockDispatch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDispatch = resolve;
        })
    );

    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input");
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/test" } });
    });
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });

    expect(mockAddPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/test",
      expect.objectContaining({ branch: "feature/test" })
    );
    expect(onClose).toHaveBeenCalled();
    expect(mockFailPendingCreation).not.toHaveBeenCalled();

    // Drain the in-flight IPC so the test doesn't leak the unresolved promise
    // across the cleanup boundary.
    resolveDispatch?.({ ok: true, result: "/test/root-worktrees/feature-test" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  });

  it("calls failPendingCreation with the failure message when the IPC rejects", async () => {
    mockDispatch.mockResolvedValue({ ok: false, error: { message: "permission denied" } });

    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input");
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/test" } });
    });
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    // Flush the void-fired async block.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mockFailPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/test",
      expect.stringContaining("permission denied")
    );
  });

  async function submitNewBranch(): Promise<void> {
    renderDialog();
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  it("marks a row whose create may still finish on its host (#18571)", async () => {
    mockDispatch.mockResolvedValue({
      ok: false,
      error: {
        message: "The operation is still running on the host",
        details: new ClientAppError(
          "OUTCOME_UNKNOWN",
          "The operation is still running on the host"
        ),
      },
    });
    await submitNewBranch();
    expect(mockFailPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/test",
      expect.stringContaining("still running"),
      { outcomeUnknown: true }
    );
    expect(mockAddPendingCreation).toHaveBeenCalledTimes(1);
  });

  it("puts the row back before failing it, in case an update took it down (#18571)", async () => {
    mockDispatch.mockResolvedValue({ ok: false, error: { message: "git exited with null" } });
    await submitNewBranch();

    expect(mockAddPendingCreation).toHaveBeenCalledTimes(2);
    expect(mockAddPendingCreation.mock.calls[1]).toEqual(mockAddPendingCreation.mock.calls[0]);
    expect(mockAddPendingCreation.mock.invocationCallOrder[1]).toBeLessThan(
      mockFailPendingCreation.mock.invocationCallOrder[0]!
    );
  });

  it.each([
    ["clears the row itself when the worktree's id is another path", "/real/feature/test", 1],
    ["leaves the row to the worktree's update when the paths match", undefined, 0],
  ])("%s (#18571)", async (_label, worktreeId, calls) => {
    mockDispatch.mockResolvedValue({
      ok: true,
      result: {
        worktreeId: worktreeId ?? "/test/root-worktrees/feature/test",
        branch: "feature/test",
      },
    });
    await submitNewBranch();
    expect(mockSelectWorktree).toHaveBeenCalled();
    expect(mockResolvePendingCreation).toHaveBeenCalledTimes(calls);
  });

  describe("on a Windows host", () => {
    beforeEach(() => {
      _resetHostPlatformForTests();
      setHostPlatformInfo({ platform: "win32" });
    });

    afterEach(() => {
      _resetHostPlatformForTests();
    });

    async function submitWithPath(path: string): Promise<void> {
      mockGetDefaultPath.mockResolvedValue(path);
      renderDialog();
      await advanceTimersGradually(500);
      await act(async () => {
        fireEvent.change(screen.getByTestId("branch-name-input"), {
          target: { value: "feature/test" },
        });
      });
      await advanceTimersGradually(500);
      await act(async () => {
        fireEvent.click(screen.getByTestId("create-worktree-button"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }

    it.each([
      ["a forward-slash drive path", "C:/dev/projects/app-worktrees/feature-test"],
      ["a backslash drive path", "C:\\dev\\projects\\app-worktrees\\feature-test"],
      ["a UNC path", "\\\\server\\share\\app-worktrees\\feature-test"],
    ])("anchors the Creating… row and its failure on %s", async (_label, path) => {
      mockDispatch.mockResolvedValue({ ok: false, error: { message: "already exists" } });

      await submitWithPath(path);

      expect(mockAddPendingCreation).toHaveBeenCalledWith(
        path,
        expect.objectContaining({ branch: "feature/test" })
      );
      expect(mockFailPendingCreation).toHaveBeenCalledWith(
        path,
        expect.stringContaining("already exists")
      );
      expect(mockNotify).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't create worktree" })
      );
    });

    it("falls back to a toast for a drive-relative path the host resolves itself", async () => {
      mockDispatch.mockResolvedValue({ ok: false, error: { message: "already exists" } });

      await submitWithPath("\\dev\\app-worktrees\\feature-test");

      expect(mockAddPendingCreation).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't create worktree" })
      );
    });
  });

  it("does not take a drive-letter path as absolute on a POSIX host", async () => {
    _resetHostPlatformForTests();
    setHostPlatformInfo({ platform: "linux" });
    mockGetDefaultPath.mockResolvedValue("C:/dev/app-worktrees/feature-test");
    mockDispatch.mockResolvedValue({ ok: false, error: { message: "boom" } });
    try {
      renderDialog();
      await advanceTimersGradually(500);
      await act(async () => {
        fireEvent.change(screen.getByTestId("branch-name-input"), {
          target: { value: "feature/test" },
        });
      });
      await advanceTimersGradually(500);
      await act(async () => {
        fireEvent.click(screen.getByTestId("create-worktree-button"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(mockAddPendingCreation).not.toHaveBeenCalled();
    } finally {
      _resetHostPlatformForTests();
    }
  });
});

describe("NewWorktreeDialog — Retry restores the failed request (#16261)", () => {
  const RETRY_ISSUE: Issue = {
    number: 77,
    title: "Retry keeps the request",
    body: "",
    state: "open",
    rawState: "open",
    url: "https://example.com/issues/77",
    assignees: [],
    labels: [],
    createdAt: 0,
    updatedAt: 0,
    rawData: null,
  };
  const RETRY_PR = {
    number: 42,
    title: "Test PR",
    body: "Closes #9",
    headRef: "develop",
    baseRef: "main",
    state: "open" as const,
    rawState: "OPEN",
    url: "https://github.com/test/repo/pull/42",
    author: { login: "user", avatarUrl: "", rawData: null },
    isDraft: false,
    merged: false,
    createdAt: 0,
    updatedAt: 0,
    rawData: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/retry-me" },
    });
    projectSettingsFixture.value = { resourceEnvironments: { staging: {} } };
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
    projectSettingsFixture.value = null;
    firstAgentFixtures.lastRecipeByProject = {};
    firstAgentFixtures.lastIssueRecipeByProject = {};
  });

  async function submitAndSettle() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  function createOptions() {
    const call = mockDispatch.mock.calls.find(([id]) => id === "worktree.create");
    return (call?.[1] as { options: Record<string, unknown> } | undefined)?.options;
  }

  /** What the resubmit hands back to the sidebar row, path included. */
  function resubmittedDraft() {
    const [path, meta] = mockAddPendingCreation.mock.calls.at(-1) as [string, object];
    return { path, ...meta };
  }

  it("resubmits an issue create on its base, remote flag, environment and path", async () => {
    const draft = retryDraft({
      path: "/custom/place/retry-me",
      branch: "feature/retry-me",
      issue: RETRY_ISSUE,
      // A bare create that linked an issue inside the dialog.
      openedForIssue: false,
      pr: null,
      baseBranch: "origin/develop",
      branchMode: "new",
      fromRemote: true,
      worktreeMode: "staging",
      recipeId: null,
      agentId: null,
      prompt: "",
      includeIssue: false,
    });
    renderDialog({ initialIssue: RETRY_ISSUE, restoreDraft: draft });
    // Past the branch list, the path suggestion and the settings that would
    // otherwise reseed base, path and environment.
    await advanceTimersGradually(800);

    expect((screen.getByTestId("worktree-path-input") as HTMLInputElement).value).toBe(
      "/custom/place/retry-me"
    );
    expect(recipePickerCalls.last).toMatchObject({ restoredRecipeId: null });

    await submitAndSettle();

    expect(createOptions()).toEqual({
      baseBranch: "origin/develop",
      newBranch: "feature/retry-me",
      path: "/custom/place/retry-me",
      fromRemote: true,
      useExistingBranch: false,
      provisionResource: true,
      worktreeMode: "staging",
    });
    expect(vi.mocked(linkProviderIssue)).toHaveBeenCalledWith("new-wt-id", RETRY_ISSUE);
    expect(resubmittedDraft()).toEqual(draft);
  });

  it("keeps the restored base and local environment over a cached list and a non-local default", async () => {
    // A first opening fills the branch cache, so the Retry seeds from it.
    const { unmount } = renderDialog();
    await advanceTimersGradually(500);
    unmount();
    // The refresh never lands, so only the cached seed can supply the base.
    mockListBranches.mockReturnValue(new Promise(() => {}));
    projectSettingsFixture.value = {
      resourceEnvironments: { staging: {} },
      defaultWorktreeMode: "staging",
    } as typeof projectSettingsFixture.value;

    renderDialog({
      restoreDraft: retryDraft({
        baseBranch: "develop",
        branchMode: "new",
        fromRemote: false,
        worktreeMode: "local",
      }),
    });
    await advanceTimersGradually(800);
    await submitAndSettle();

    expect(createOptions()).toMatchObject({
      baseBranch: "develop",
      newBranch: "feature/test",
      fromRemote: false,
      worktreeMode: "local",
      provisionResource: undefined,
    });
  });

  it("reopens an existing-branch create in existing mode on its branch", async () => {
    const draft = retryDraft({
      path: "/test/root-worktrees/feature/existing-work",
      branch: "feature/existing-work",
      issue: null,
      openedForIssue: false,
      pr: null,
      baseBranch: "main",
      branchMode: "existing",
      fromRemote: false,
      worktreeMode: "local",
      recipeId: null,
      agentId: null,
      prompt: "",
      includeIssue: false,
    });
    renderDialog({ restoreDraft: draft });
    await advanceTimersGradually(800);

    const existingRadio = screen.getByRole("radio", { name: /existing branch/i });
    expect(existingRadio.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("existing-branch-picker").textContent).toContain(
      "feature/existing-work"
    );

    await submitAndSettle();

    expect(createOptions()).toMatchObject({
      baseBranch: "feature/existing-work",
      newBranch: "feature/existing-work",
      useExistingBranch: true,
      fromRemote: false,
    });
    expect(resubmittedDraft()).toEqual(draft);
  });

  it("sends a PR checkout's source PR again", async () => {
    const draft = retryDraft({
      path: "/test/root-worktrees/develop",
      branch: "develop",
      issue: null,
      openedForIssue: false,
      pr: RETRY_PR,
      // What the PR's head resolved to when it was first submitted.
      baseBranch: "origin/develop",
      branchMode: "new",
      fromRemote: true,
      worktreeMode: "local",
      recipeId: null,
      agentId: null,
      prompt: "",
      includeIssue: false,
    });
    renderDialog({ initialPR: RETRY_PR, restoreDraft: draft });
    await advanceTimersGradually(800);
    await submitAndSettle();

    expect(createOptions()).toMatchObject({
      baseBranch: "origin/develop",
      newBranch: "develop",
      useExistingBranch: true,
      sourcePrNumber: 42,
      sourcePrTitle: "Test PR",
      sourcePrUrl: "https://github.com/test/repo/pull/42",
      sourcePrLinkedIssueNumber: 9,
    });
    expect(resubmittedDraft()).toEqual(draft);
  });

  it("resolves a PR checkout's head again rather than trusting the saved base", async () => {
    renderDialog({
      initialPR: RETRY_PR,
      restoreDraft: retryDraft({
        path: "/test/root-worktrees/develop",
        branch: "develop",
        pr: RETRY_PR,
        baseBranch: "origin/stale",
        fromRemote: false,
      }),
    });
    await advanceTimersGradually(800);
    await submitAndSettle();

    expect(createOptions()).toMatchObject({ baseBranch: "origin/develop", sourcePrNumber: 42 });
  });

  it.each([
    ["No recipe", null],
    ["a cloned layout", CLONE_LAYOUT_ID],
    ["a listed recipe", "recipe-2"],
  ])("hands the recipe picker a Retry's %s", async (_label, recipeId) => {
    renderDialog({ restoreDraft: retryDraft({ recipeId }) });
    await advanceTimersGradually(100);
    expect(recipePickerCalls.last).toMatchObject({ restoredRecipeId: recipeId });
  });

  it("hands the recipe picker no restored recipe outside a Retry", async () => {
    renderDialog({ initialRecipeId: "recipe-2" });
    await advanceTimersGradually(100);
    expect(recipePickerCalls.last).toMatchObject({ restoredRecipeId: undefined });
  });

  it.each([
    ["a bare create's", false, "bare-recipe"],
    ["an issue create's", true, "issue-recipe"],
  ])(
    "reads %s remembered setup, whatever issue it linked",
    async (_label, openedForIssue, expected) => {
      firstAgentFixtures.lastRecipeByProject = { "test-project": "bare-recipe" };
      firstAgentFixtures.lastIssueRecipeByProject = { "test-project": "issue-recipe" };
      // The sidebar's Retry opens with the linked issue, if any, as the dialog's issue.
      renderDialog({
        initialIssue: openedForIssue ? null : RETRY_ISSUE,
        restoreDraft: retryDraft({ issue: openedForIssue ? null : RETRY_ISSUE, openedForIssue }),
      });
      await advanceTimersGradually(100);
      expect(recipePickerCalls.last?.lastSelectedWorktreeRecipeId).toBe(expected);
    }
  );

  it("records an issue create's opening, so its Retry reads the same setup", async () => {
    renderDialog({ initialIssue: RETRY_ISSUE });
    await advanceTimersGradually(800);
    await submitAndSettle();

    expect(resubmittedDraft()).toMatchObject({ issue: RETRY_ISSUE, openedForIssue: true });
  });

  it("restores each Retry on a dialog kept mounted, then opens clean", async () => {
    const onClose = vi.fn();
    const dialog = (isOpen: boolean, restoreDraft: PendingCreationDraft | null) => (
      <NewWorktreeDialog
        isOpen={isOpen}
        onClose={onClose}
        rootPath="/test/root"
        restoreDraft={restoreDraft}
      />
    );
    const pathValue = () => (screen.getByTestId("worktree-path-input") as HTMLInputElement).value;
    const { rerender } = render(
      dialog(
        true,
        retryDraft({
          path: "/custom/retry-a",
          branch: "feature/retry-a",
          branchMode: "new",
          agentId: "claude",
          prompt: "first draft",
        })
      )
    );
    await advanceTimersGradually(800);
    expect((screen.getByTestId("branch-name-input") as HTMLInputElement).value).toBe(
      "feature/retry-a"
    );
    expect(pathValue()).toBe("/custom/retry-a");

    rerender(dialog(false, null));
    rerender(
      dialog(
        true,
        retryDraft({
          path: "/custom/old-fix",
          branch: "bugfix/old-fix",
          branchMode: "existing",
          agentId: null,
          prompt: "",
        })
      )
    );
    await advanceTimersGradually(800);
    expect(
      screen.getByRole("radio", { name: /existing branch/i }).getAttribute("aria-checked")
    ).toBe("true");
    expect(screen.getByTestId("existing-branch-picker").textContent).toContain("bugfix/old-fix");
    expect(pathValue()).toBe("/custom/old-fix");
    expect(screen.queryByTestId("first-agent-prompt")).toBeNull();

    rerender(dialog(false, null));
    rerender(dialog(true, null));
    await advanceTimersGradually(800);
    expect(
      screen.getByRole("radio", { name: /existing branch/i }).getAttribute("aria-checked")
    ).toBe("false");
    expect((screen.getByTestId("branch-name-input") as HTMLInputElement).value).toBe("");
    expect(pathValue()).toBe("");
  });

  it("gives a Retry whose branch is renamed a path for the new name", async () => {
    renderDialog({
      restoreDraft: retryDraft({ path: "/custom/place/retry-me", branch: "feature/retry-me" }),
    });
    await advanceTimersGradually(800);

    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/retry-fixed" },
      });
    });
    await advanceTimersGradually(500);

    expect((screen.getByTestId("worktree-path-input") as HTMLInputElement).value).toBe(
      "/test/root-worktrees/feature/retry-fixed"
    );
  });

  it("asks before a Retry is closed, since the failed row is already gone", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose, restoreDraft: retryDraft() });
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Discard changes" })).toBeDefined();
  });
});

describe("NewWorktreeDialog — branch list cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/test" },
    });
    mockGetCurrentUser.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the skeleton on first-ever open once the load outlasts the onset gate", async () => {
    mockListBranches.mockReturnValue(new Promise(() => {}));
    renderDialog();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UI_SKELETON_GATE_MS);
    });

    expect(screen.getByRole("status", { name: "Loading branches" })).toBeDefined();
    expect(screen.queryByTestId("branch-name-input")).toBeNull();
  });

  it("renders the form immediately on reopen from the cached branch list", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    cleanup();

    mockListBranches.mockReturnValue(new Promise(() => {}));
    renderDialog();

    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByTestId("branch-name-input")).toBeDefined();
    expect(document.getElementById("base-branch")?.textContent).toContain("main");
  });

  it("keeps the cached form when the background refresh fails", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    cleanup();

    mockListBranches.mockRejectedValueOnce(new Error("refresh failed"));
    renderDialog();
    await advanceTimersGradually(500);

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("branch-name-input")).toBeDefined();
    expect(document.getElementById("base-branch")?.textContent).toContain("main");
  });

  it("resolves a PR head that lives on a non-origin remote without re-fetching", async () => {
    // Fork layout: the forge is `upstream`, so the PR head is only ever
    // tracked as `upstream/<headRef>` (#11747). Probing `origin/<headRef>`
    // misses it and triggers a redundant fetch.
    mockListBranches.mockResolvedValue([
      { name: "main", current: true, commit: "abc123" },
      { name: "upstream/feature/test", current: false, commit: "zzz999", remote: "upstream" },
    ]);
    renderDialog({
      initialPR: {
        number: 42,
        title: "Test PR",
        body: "",
        headRef: "feature/test",
        baseRef: "main",
        state: "open",
        rawState: "OPEN",
        url: "https://github.com/test/repo/pull/42",
        author: { login: "user", avatarUrl: "", rawData: null },
        isDraft: false,
        merged: false,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      },
    });
    await advanceTimersGradually(500);

    expect(mockFetchPRBranch).not.toHaveBeenCalled();
    expect(document.getElementById("base-branch")?.textContent).toContain("upstream/feature/test");
  });

  it("falls through to the PR fetch when two remotes carry the same head name", async () => {
    // A branch name is not a PR identity: origin/feature/test and
    // upstream/feature/test can be different commits, and the dialog has no
    // way to tell which repo the PR belongs to. Building from the wrong one is
    // worse than paying for the authoritative PR-number fetch.
    mockListBranches.mockResolvedValue([
      { name: "main", current: true, commit: "abc123" },
      { name: "origin/feature/test", current: false, commit: "aaa111", remote: "origin" },
      { name: "upstream/feature/test", current: false, commit: "bbb222", remote: "upstream" },
    ]);
    renderDialog({
      initialPR: {
        number: 44,
        title: "Test PR",
        body: "",
        headRef: "feature/test",
        baseRef: "main",
        state: "open",
        rawState: "OPEN",
        url: "https://github.com/test/repo/pull/44",
        author: { login: "user", avatarUrl: "", rawData: null },
        isDraft: false,
        merged: false,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      },
    });
    await advanceTimersGradually(500);

    expect(mockFetchPRBranch).toHaveBeenCalledWith("/test/root", 44, "feature/test");
  });

  it("does not mistake a nested branch for the PR head", async () => {
    // `origin/feature/test` must not satisfy a head named `test` — an exact
    // `<remote>/<headRef>` match, not a suffix match.
    mockListBranches.mockResolvedValue([
      { name: "main", current: true, commit: "abc123" },
      { name: "origin/feature/test", current: false, commit: "zzz999", remote: "origin" },
    ]);
    renderDialog({
      initialPR: {
        number: 43,
        title: "Test PR",
        body: "",
        headRef: "test",
        baseRef: "main",
        state: "open",
        rawState: "OPEN",
        url: "https://github.com/test/repo/pull/43",
        author: { login: "user", avatarUrl: "", rawData: null },
        isDraft: false,
        merged: false,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      },
    });
    await advanceTimersGradually(500);

    expect(mockFetchPRBranch).toHaveBeenCalledWith("/test/root", 43, "test");
  });

  it("bypasses the cache and keeps the skeleton for PR checkout opens", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    cleanup();

    mockListBranches.mockReturnValue(new Promise(() => {}));
    renderDialog({
      initialPR: {
        number: 42,
        title: "Test PR",
        body: "",
        headRef: "feature/test",
        baseRef: "main",
        state: "open",
        rawState: "OPEN",
        url: "https://github.com/test/repo/pull/42",
        author: { login: "user", avatarUrl: "", rawData: null },
        isDraft: false,
        merged: false,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UI_SKELETON_GATE_MS);
    });

    expect(screen.getByRole("status", { name: "Loading branches" })).toBeDefined();
    expect(screen.queryByTestId("branch-name-input")).toBeNull();
  });
});

describe("NewWorktreeDialog — branch loading skeleton timing", () => {
  const STEP_MS = 10;
  const LOADING_HINT = "Loading branches…";
  const observers: MutationObserver[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    delete document.body.dataset.performanceMode;
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
  });

  afterEach(() => {
    for (const observer of observers.splice(0)) observer.disconnect();
    cleanup();
    dialogMock.keepChildrenWhenClosed = false;
    delete document.body.dataset.performanceMode;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  function resolveBranchesAfter(ms: number) {
    mockListBranches.mockImplementation(
      () => new Promise<BranchInfo[]>((resolve) => setTimeout(() => resolve(TEST_BRANCHES), ms))
    );
  }

  const skeleton = () => screen.queryByRole("status", { name: "Loading branches" });
  const branchInput = () => screen.queryByTestId("branch-name-input");
  const loadingHint = () => screen.queryByText(LOADING_HINT) !== null;
  const reservation = () => document.querySelector<HTMLElement>('[inert][aria-hidden="true"]');
  const SKELETON_SELECTOR = '[role="status"][aria-label="Loading branches"]';
  const FORM_SELECTOR = '[data-testid="branch-name-input"]';

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  /** Steps the clock, recording each step what the branch area and footer showed. */
  async function sample(totalMs: number, startAt = 0) {
    const frames: { at: number; skeleton: boolean; form: boolean; hint: boolean }[] = [];
    for (let at = STEP_MS; at <= totalMs; at += STEP_MS) {
      await advance(STEP_MS);
      frames.push({
        at: startAt + at,
        skeleton: skeleton() !== null,
        form: branchInput() !== null,
        hint: loadingHint(),
      });
    }
    return frames;
  }

  /**
   * Whether `selector` was mounted or unmounted while watching, including in a
   * commit a later one in the same act() replaced: a removed subtree keeps its
   * descendants, so the removal record still shows what was there. Assumes the
   * selector's attributes don't change on a node React reuses.
   */
  function watchMounts(selector: string) {
    let seen = false;
    const scan = (records: MutationRecord[]) => {
      for (const record of records) {
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (node instanceof Element && (node.matches(selector) || node.querySelector(selector)))
            seen = true;
        }
      }
    };
    // Records are handed to the callback whenever microtasks run, and only the
    // ones not yet delivered come back from takeRecords(), so both read them.
    const observer = new MutationObserver(scan);
    observer.observe(document.body, { childList: true, subtree: true });
    observers.push(observer);
    return () => {
      scan(observer.takeRecords());
      return seen;
    };
  }

  it("never mounts the skeleton when branches resolve inside the onset gate", async () => {
    const skeletonMounted = watchMounts(SKELETON_SELECTOR);
    resolveBranchesAfter(UI_SKELETON_GATE_MS / 4);
    renderDialog();

    expect(skeleton()).toBeNull();
    expect(branchInput()).toBeNull();
    // The form's footprint is held, drawn by nothing and out of reach.
    expect(reservation()?.textContent).toContain("Destination");
    expect(loadingHint()).toBe(false);
    // AppDialog is told to put initial focus on its surface while there is no field.
    const dialog = screen.getByTestId("new-worktree-dialog");
    expect(dialog.getAttribute("data-initial-focus")).toBe("surface");
    const frames = await sample(UI_SKELETON_GATE_MS + UI_SKELETON_FLOOR_MS);

    expect(skeletonMounted()).toBe(false);
    expect(frames.filter((f) => f.skeleton || f.hint)).toEqual([]);
    expect(frames.find((f) => f.form)?.at).toBeLessThanOrEqual(UI_SKELETON_GATE_MS);
    expect(reservation()).toBeNull();
    expect(dialog.getAttribute("data-initial-focus")).toBeNull();
    expect(document.activeElement).toBe(branchInput());
  });

  it("never mounts the skeleton for a load that resolves a millisecond before the gate", async () => {
    const skeletonMounted = watchMounts(SKELETON_SELECTOR);
    resolveBranchesAfter(UI_SKELETON_GATE_MS - 1);
    renderDialog();

    await advance(UI_SKELETON_GATE_MS - 1);
    expect(branchInput()).not.toBeNull();
    await sample(UI_SKELETON_FLOOR_MS);

    expect(skeletonMounted()).toBe(false);
    expect(document.activeElement).toBe(branchInput());
  });

  it("never mounts the skeleton when the load settles in the batch the gate fires in", async () => {
    const skeletonMounted = watchMounts(SKELETON_SELECTOR);
    resolveBranchesAfter(UI_SKELETON_GATE_MS);
    renderDialog();

    // One act: the gate's timer and the load land in the same render.
    await advance(UI_SKELETON_GATE_MS);
    expect(branchInput()).not.toBeNull();
    await sample(UI_SKELETON_FLOOR_MS);

    expect(skeletonMounted()).toBe(false);
    expect(branchInput()).not.toBeNull();
  });

  it("shows the skeleton at the gate and holds it to the millisecond of the floor", async () => {
    const loadMs = UI_SKELETON_GATE_MS + 2 * STEP_MS;
    resolveBranchesAfter(loadMs);
    renderDialog();

    await advance(UI_SKELETON_GATE_MS - 1);
    expect(skeleton()).toBeNull();
    expect(branchInput()).toBeNull();
    await advance(1);
    expect(skeleton()).not.toBeNull();

    // The load settles 20ms in, in an act of its own so it commits then; the
    // floor still runs from the skeleton's appearance.
    await advance(loadMs - UI_SKELETON_GATE_MS);
    expect(skeleton()).not.toBeNull();
    await advance(UI_SKELETON_GATE_MS + UI_SKELETON_FLOOR_MS - loadMs - 1);
    expect(skeleton()).not.toBeNull();
    expect(branchInput()).toBeNull();
    await advance(1);
    expect(skeleton()).toBeNull();
    expect(branchInput()).not.toBeNull();

    await advance(0);
    expect(document.activeElement).toBe(branchInput());
  });

  it("goes from held space to the skeleton to the form, with no form before the skeleton", async () => {
    const formMounted = watchMounts(FORM_SELECTOR);
    resolveBranchesAfter(UI_SKELETON_GATE_MS + 2 * STEP_MS);
    renderDialog();

    const beforeGate = await sample(UI_SKELETON_GATE_MS - STEP_MS);
    expect(beforeGate.some((f) => f.skeleton || f.form || f.hint)).toBe(false);
    // Not even the first commit of a cold open, before the bootstrap ran.
    expect(formMounted()).toBe(false);

    const frames = await sample(UI_SKELETON_FLOOR_MS + 12 * STEP_MS, UI_SKELETON_GATE_MS - STEP_MS);

    const shown = frames.filter((f) => f.skeleton);
    expect(shown[0]?.at).toBe(UI_SKELETON_GATE_MS);
    // Never both, never neither once shown: the skeleton hands straight to the form.
    expect(frames.some((f) => f.skeleton && f.form)).toBe(false);
    expect(frames.filter((f) => !f.skeleton && !f.form)).toEqual([]);
    // The footer says it's loading exactly while the skeleton does.
    expect(frames.filter((f) => f.hint !== f.skeleton)).toEqual([]);
    expect(document.activeElement).toBe(branchInput());
  });

  it("measures the floor from the skeleton's appearance, not from the load settling", async () => {
    resolveBranchesAfter(UI_SKELETON_GATE_MS + UI_SKELETON_FLOOR_MS - 4 * STEP_MS);
    renderDialog();

    const frames = await sample(UI_SKELETON_GATE_MS + 2 * UI_SKELETON_FLOOR_MS);

    expect(frames.find((f) => f.form)?.at).toBe(UI_SKELETON_GATE_MS + UI_SKELETON_FLOOR_MS);
    expect(document.activeElement).toBe(branchInput());
  });

  it("swaps a load that outlasts the floor out the moment it resolves", async () => {
    const loadMs = UI_SKELETON_GATE_MS + UI_SKELETON_FLOOR_MS + 15 * STEP_MS;
    resolveBranchesAfter(loadMs);
    renderDialog();

    // Through the gate on its own: React holds an act()'s updates until it
    // exits, so one long advance would commit the skeleton, and start its
    // floor, only at the end of it.
    await advance(UI_SKELETON_GATE_MS);
    expect(skeleton()).not.toBeNull();
    await advance(loadMs - UI_SKELETON_GATE_MS - 1);
    expect(skeleton()).not.toBeNull();
    expect(branchInput()).toBeNull();
    await advance(1);
    expect(skeleton()).toBeNull();
    expect(branchInput()).not.toBeNull();
  });

  it("starts a fresh gate when reopened after a close mid-load", async () => {
    mockListBranches.mockReturnValue(new Promise(() => {}));
    const props = { onClose: vi.fn(), rootPath: "/test/root" };
    const { rerender } = render(<NewWorktreeDialog isOpen={true} {...props} />);
    await sample(UI_SKELETON_GATE_MS + 5 * STEP_MS);
    expect(skeleton()).not.toBeNull();

    rerender(<NewWorktreeDialog isOpen={false} {...props} />);
    await advance(STEP_MS);
    resolveBranchesAfter(UI_SKELETON_GATE_MS + 2 * STEP_MS);
    const skeletonMounted = watchMounts(SKELETON_SELECTOR);
    rerender(<NewWorktreeDialog isOpen={true} {...props} />);

    // Neither the last opening's skeleton nor its floor carries over.
    await advance(UI_SKELETON_GATE_MS - 1);
    expect(skeletonMounted()).toBe(false);
    await advance(1);
    expect(skeleton()).not.toBeNull();
    await sample(UI_SKELETON_FLOOR_MS);
    expect(skeleton()).toBeNull();
    await advance(0);
    expect(document.activeElement).toBe(branchInput());
  });

  it("holds space again on a cold reopen after an opening that showed the form", async () => {
    resolveBranchesAfter(UI_SKELETON_GATE_MS / 4);
    const props = { onClose: vi.fn(), rootPath: "/test/root" };
    const { rerender } = render(<NewWorktreeDialog isOpen={true} {...props} />);
    await sample(UI_SKELETON_GATE_MS);
    expect(branchInput()).not.toBeNull();

    rerender(<NewWorktreeDialog isOpen={false} {...props} />);
    await advance(STEP_MS);
    clearBranchListCache();
    resolveBranchesAfter(UI_SKELETON_GATE_MS + 2 * STEP_MS);
    const formMounted = watchMounts(FORM_SELECTOR);
    rerender(<NewWorktreeDialog isOpen={true} {...props} />);

    expect(reservation()).not.toBeNull();
    await advance(UI_SKELETON_GATE_MS - 1);
    expect(formMounted()).toBe(false);
    expect(reservation()).not.toBeNull();
    await advance(1);
    expect(skeleton()).not.toBeNull();
  });

  it.each([
    ["clicking Create", () => fireEvent.click(screen.getByTestId("create-worktree-button"))],
    ["Cmd+Enter", () => fireEvent.keyDown(window, { key: "Enter", metaKey: true })],
    ["Ctrl+Enter", () => fireEvent.keyDown(window, { key: "Enter", ctrlKey: true })],
  ])("holds %s back while the floor keeps the skeleton up", async (_name, submit) => {
    resolveBranchesAfter(UI_SKELETON_GATE_MS + 2 * STEP_MS);
    renderDialog();
    await sample(UI_SKELETON_GATE_MS + 5 * STEP_MS);
    expect(skeleton()).not.toBeNull();
    const create = screen.getByTestId("create-worktree-button");
    expect(create.getAttribute("aria-disabled")).toBe("true");

    // A submit that got through would validate the empty name and leave its
    // error waiting on the form.
    await act(async () => submit());
    await sample(UI_SKELETON_FLOOR_MS);
    expect(branchInput()).not.toBeNull();
    expect(create.getAttribute("aria-disabled")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => submit());
    expect(screen.queryByRole("alert")).not.toBeNull();
  });

  it.each([
    ["mid-load", null],
    ["mid-floor", UI_SKELETON_GATE_MS + 2 * STEP_MS],
  ])("keeps the skeleton through the exit when closed %s", async (_name, loadMs) => {
    dialogMock.keepChildrenWhenClosed = true;
    if (loadMs === null) mockListBranches.mockReturnValue(new Promise(() => {}));
    else resolveBranchesAfter(loadMs);
    const props = { onClose: vi.fn(), rootPath: "/test/root" };
    const { rerender } = render(<NewWorktreeDialog isOpen={true} {...props} />);
    await sample(UI_SKELETON_GATE_MS + 5 * STEP_MS);
    expect(skeleton()).not.toBeNull();

    const formMounted = watchMounts(FORM_SELECTOR);
    rerender(<NewWorktreeDialog isOpen={false} {...props} />);
    const frames = await sample(UI_SKELETON_FLOOR_MS);

    expect(frames.filter((f) => !f.skeleton || !f.hint)).toEqual([]);
    expect(formMounted()).toBe(false);
    // Create is still mounted for the fade, and as held as it was at the close.
    const create = screen.getByTestId("create-worktree-button");
    expect(create.getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the form up through the gate on a Retry after a failed load", async () => {
    mockListBranches.mockRejectedValueOnce(new Error("not a git repository"));
    renderDialog();
    await sample(UI_SKELETON_GATE_MS);
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(branchInput()).not.toBeNull();

    resolveBranchesAfter(UI_SKELETON_GATE_MS / 4);
    const formMounted = watchMounts(FORM_SELECTOR);
    const skeletonMounted = watchMounts(SKELETON_SELECTOR);
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(screen.getByTestId("create-worktree-button").getAttribute("aria-disabled")).toBe("true");
    // On screen but out of reach: a field touched against the emptied list
    // would keep the reloaded one from seeding the base.
    expect(branchInput()?.closest("[inert]")).not.toBeNull();
    const frames = await sample(UI_SKELETON_GATE_MS + UI_SKELETON_FLOOR_MS);

    expect(frames.filter((f) => !f.form)).toEqual([]);
    expect(branchInput()?.closest("[inert]")).toBeNull();
    expect(formMounted()).toBe(false);
    expect(skeletonMounted()).toBe(false);
    expect(document.getElementById("base-branch")?.textContent).toContain("main");
  });

  it("swaps the skeleton out as soon as branches resolve in performance mode", async () => {
    document.body.dataset.performanceMode = "true";
    const loadMs = UI_SKELETON_GATE_MS + 2 * STEP_MS;
    resolveBranchesAfter(loadMs);
    renderDialog();

    await advance(UI_SKELETON_GATE_MS);
    expect(skeleton()).not.toBeNull();
    await advance(loadMs - UI_SKELETON_GATE_MS - 1);
    expect(skeleton()).not.toBeNull();
    await advance(1);
    expect(skeleton()).toBeNull();
    expect(branchInput()).not.toBeNull();
    await advance(0);
    expect(document.activeElement).toBe(branchInput());
  });
});

describe("NewWorktreeDialog — ARIA validation wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/test" },
    });
    mockGetCurrentUser.mockResolvedValue(null);
    mockAssignIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  it("sets aria-invalid and aria-describedby on the new-branch input when branch name is empty", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input");
    expect(branchInput.getAttribute("aria-invalid")).toBeNull();

    const createButton = screen.getByTestId("create-worktree-button");
    createButton.focus();
    await act(async () => {
      fireEvent.click(createButton);
    });

    // The failed Create hands the cursor to the field its error sits under.
    expect(document.activeElement).toBe(branchInput);

    const alert = screen.getByRole("alert");
    expect(alert.id).toBe("validation-error");
    expect(alert.textContent).toContain("Please enter a branch name");

    expect(branchInput.getAttribute("aria-invalid")).toBe("true");
    expect(branchInput.getAttribute("aria-describedby") ?? "").toContain("validation-error");

    const pathInput = screen.getByTestId("worktree-path-input");
    expect(pathInput.getAttribute("aria-invalid")).toBeNull();

    const baseBranchButton = document.getElementById("base-branch");
    expect(baseBranchButton?.getAttribute("aria-invalid")).toBeNull();
  });

  it("sets aria-invalid on the worktree-path input when path is empty after valid branch name", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input");
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/new-feature" } });
    });
    await advanceTimersGradually(1000);

    const pathInput = screen.getByTestId("worktree-path-input") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(pathInput, { target: { value: "" } });
    });

    const createButton = screen.getByTestId("create-worktree-button");
    createButton.focus();
    await act(async () => {
      fireEvent.click(createButton);
    });

    expect(document.activeElement).toBe(pathInput);
    expect(screen.getByRole("alert").textContent).toContain("Please enter a worktree path");
    expect(pathInput.getAttribute("aria-invalid")).toBe("true");
    expect(pathInput.getAttribute("aria-describedby")).toBe("validation-error");
    expect(branchInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("sets aria-invalid on the base-branch combobox when no base branch is selected", async () => {
    mockListBranches.mockRejectedValueOnce(new Error("no branches"));
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input");
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/new" } });
    });
    await advanceTimersGradually(500);

    const baseBranchButton = document.getElementById("base-branch");
    expect(baseBranchButton?.getAttribute("aria-invalid")).toBeNull();

    const createButton = screen.getByTestId("create-worktree-button");
    createButton.focus();
    await act(async () => {
      fireEvent.click(createButton);
    });

    expect(document.activeElement).toBe(baseBranchButton);
    const alerts = screen.getAllByRole("alert");
    const validationAlert = alerts.find((el) => el.id === "validation-error");
    expect(validationAlert).toBeDefined();
    // The list failed, not the pick: the load failure stands in for "select a
    // base branch" and carries the id the combobox is described by.
    expect(validationAlert?.textContent).toContain("Failed to load branches");
    expect(validationAlert?.textContent).not.toContain("Please select a base branch");

    expect(baseBranchButton?.getAttribute("aria-invalid")).toBe("true");
    expect(baseBranchButton?.getAttribute("aria-describedby")).toBe("validation-error");
  });

  it("moves focus to the failing field on a failed Cmd/Ctrl+Enter", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/new-feature" } });
    });
    await advanceTimersGradually(1000);

    const pathInput = screen.getByTestId("worktree-path-input") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(pathInput, { target: { value: "" } });
    });

    branchInput.focus();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    });

    expect(screen.getByRole("alert").textContent).toContain("Please enter a worktree path");
    expect(document.activeElement).toBe(pathInput);
  });

  it("submits on Cmd/Ctrl+Enter from the name field without completing an open prefix", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input") as HTMLInputElement;
    const pathInput = screen.getByTestId("worktree-path-input") as HTMLInputElement;
    branchInput.focus();
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "d" } });
    });
    await advanceTimersGradually(1000);
    await act(async () => {
      fireEvent.change(pathInput, { target: { value: "" } });
    });
    branchInput.focus();
    expect(branchInput.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      fireEvent.keyDown(branchInput, { key: "Enter", ctrlKey: true });
    });
    await advanceTimersGradually(100);

    expect(branchInput.value).toBe("d");
    expect(screen.getByRole("alert").textContent).toContain("Please enter a worktree path");
    expect(document.activeElement).toBe(pathInput);
  });

  it("keeps a failed branch list on screen while other fields are edited", async () => {
    mockListBranches.mockRejectedValueOnce(new Error("not a git repository"));
    renderDialog();
    await advanceTimersGradually(500);

    const failure = () => screen.queryByText(/Failed to load branches: not a git repository/);
    expect(failure()).not.toBeNull();

    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/new" },
      });
    });
    await advanceTimersGradually(500);

    expect(failure()).not.toBeNull();
    expect(screen.getByTestId("branch-name-input").getAttribute("aria-invalid")).toBeNull();

    // And retrying reloads the list rather than only dismissing the message.
    mockListBranches.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    await advanceTimersGradually(500);
    expect(mockListBranches).toHaveBeenCalled();
  });

  it("clears aria-invalid when the user types in the failing field", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });

    const branchInput = screen.getByTestId("branch-name-input") as HTMLInputElement;
    expect(branchInput.getAttribute("aria-invalid")).toBe("true");

    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "f" } });
    });

    expect(branchInput.getAttribute("aria-invalid")).toBeNull();
    expect(branchInput.getAttribute("aria-describedby") ?? "").not.toContain("validation-error");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears aria-invalid on the failing field when switching modes", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });

    const branchInput = screen.getByTestId("branch-name-input");
    expect(branchInput.getAttribute("aria-invalid")).toBe("true");

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /existing branch/i }));
    });

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps spellcheck and text assistance off the branch name and path", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    // Both hold identifiers, not prose: a squiggle under "feature/add-user-auth"
    // flags nothing wrong, and autocorrect or capitalisation would change it.
    for (const testId of ["branch-name-input", "worktree-path-input"]) {
      const input = screen.getByTestId(testId) as HTMLInputElement;
      expect(input.getAttribute("spellcheck")).toBe("false");
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.getAttribute("autocorrect")).toBe("off");
      expect(input.getAttribute("autocapitalize")).toBe("off");
    }
  });
});

describe("NewWorktreeDialog — self-assign cache mutation", () => {
  const ROOT = "/test/root";
  const ISSUE_CACHE_KEY = buildCacheKey(ROOT, "issue", "open", "created");

  function makeIssue(overrides: Partial<Issue> = {}): Issue {
    return {
      number: 42,
      title: "Fix the thing",
      body: "",
      state: "open",
      rawState: "open",
      url: "https://example.com/issues/42",
      assignees: [],
      labels: [],
      createdAt: 0,
      updatedAt: 0,
      rawData: null,
      ...overrides,
    };
  }

  function seedIssueCache(issue: Issue): void {
    setCache(ISSUE_CACHE_KEY, {
      items: [issue],
      nextCursor: null,
      hasMore: false,
      timestamp: 0,
    });
  }

  function cachedIssue(): Issue {
    const entry = getCache(ISSUE_CACHE_KEY);
    if (!entry) throw new Error("expected cache entry to exist");
    return entry.items[0] as Issue;
  }

  // Drive the dialog through a successful create with self-assign enabled.
  async function createWithSelfAssign(): Promise<void> {
    renderDialog({ initialIssue: makeIssue() });
    await advanceTimersGradually(500);

    const branchInput = screen.getByTestId("branch-name-input");
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/fix-thing" } });
    });
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    // Flush the void-fired async create/assign block.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetForgeResourceCache();
    mockAssignWorktreeToSelf = true;
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/test" },
    });
    mockGetCurrentUser.mockResolvedValue({
      login: "testuser",
      avatarUrl: "https://example.com/avatar.png",
      rawData: null,
    });
    mockAssignIssue.mockResolvedValue(undefined);
    mockUnassignIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
    mockAssignWorktreeToSelf = false;
    resetForgeResourceCache();
  });

  it("patches the cached issue assignees after a successful self-assign", async () => {
    seedIssueCache(makeIssue());
    const genBefore = getGeneration(ISSUE_CACHE_KEY);

    await createWithSelfAssign();

    expect(mockAssignIssue).toHaveBeenCalledWith(ROOT, 42, "testuser");
    expect(cachedIssue().assignees.map((a) => a.login)).toContain("testuser");
    // The current user's avatar rides along so the optimistic row matches.
    expect(cachedIssue().assignees.find((a) => a.login === "testuser")?.avatarUrl).toBe(
      "https://example.com/avatar.png"
    );
    // Generation bumps so any in-flight list fetch is discarded.
    expect(getGeneration(ISSUE_CACHE_KEY)).toBeGreaterThan(genBefore);
  });

  it("does not duplicate an already-present assignee", async () => {
    seedIssueCache(
      makeIssue({ assignees: [{ login: "testuser", avatarUrl: undefined, rawData: null }] })
    );
    const genBefore = getGeneration(ISSUE_CACHE_KEY);

    await createWithSelfAssign();

    expect(cachedIssue().assignees.filter((a) => a.login === "testuser")).toHaveLength(1);
    // No effective change → no generation bump (in-flight fetches stay valid).
    expect(getGeneration(ISSUE_CACHE_KEY)).toBe(genBefore);
  });

  it("leaves unrelated issues untouched", async () => {
    const other = makeIssue({ number: 99, assignees: [] });
    setCache(ISSUE_CACHE_KEY, {
      items: [other],
      nextCursor: null,
      hasMore: false,
      timestamp: 0,
    });
    const genBefore = getGeneration(ISSUE_CACHE_KEY);

    await createWithSelfAssign();

    expect((getCache(ISSUE_CACHE_KEY)?.items[0] as Issue).assignees).toHaveLength(0);
    expect(getGeneration(ISSUE_CACHE_KEY)).toBe(genBefore);
  });

  it("auto-dismisses the assign toast instead of leaving it sticky", async () => {
    const { notify } = await import("@/lib/notify");
    seedIssueCache(makeIssue());

    await createWithSelfAssign();

    const assignedCall = vi
      .mocked(notify)
      .mock.calls.find(([payload]) => payload.title === "Issue assigned");
    expect(assignedCall).toBeDefined();
    // The Undo action would otherwise make notify() default this toast to a
    // sticky duration of 0; assert it carries an explicit finite window so it
    // dismisses on its own rather than lingering until manually closed.
    const duration = assignedCall?.[0].duration;
    expect(duration).toBeGreaterThan(0);
    expect(duration).toBeLessThanOrEqual(10_000);
  });

  it("reverses the optimistic patch when the undo action fires", async () => {
    const { notify } = await import("@/lib/notify");
    seedIssueCache(makeIssue());

    await createWithSelfAssign();
    expect(cachedIssue().assignees.map((a) => a.login)).toContain("testuser");

    const assignedCall = vi
      .mocked(notify)
      .mock.calls.find(([payload]) => payload.title === "Issue assigned");
    expect(assignedCall).toBeDefined();
    const onUndo = assignedCall?.[0].action?.onClick;
    expect(onUndo).toBeTypeOf("function");

    await act(async () => {
      onUndo?.();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mockUnassignIssue).toHaveBeenCalledWith(ROOT, 42, "testuser");
    expect(cachedIssue().assignees.map((a) => a.login)).not.toContain("testuser");
  });

  it("keeps the optimistic patch when the unassign call fails", async () => {
    const { notify } = await import("@/lib/notify");
    mockUnassignIssue.mockRejectedValue(new Error("network down"));
    seedIssueCache(makeIssue());

    await createWithSelfAssign();

    const onUndo = vi
      .mocked(notify)
      .mock.calls.find(([payload]) => payload.title === "Issue assigned")?.[0].action?.onClick;

    await act(async () => {
      onUndo?.();
      await vi.advanceTimersByTimeAsync(0);
    });

    // Unassign rejected → cache must NOT be reverted.
    expect(cachedIssue().assignees.map((a) => a.login)).toContain("testuser");
  });

  it("patches every cached issue slot, not just one filter/sort view", async () => {
    const updatedKey = buildCacheKey(ROOT, "issue", "open", "updated");
    seedIssueCache(makeIssue());
    setCache(updatedKey, {
      items: [makeIssue()],
      nextCursor: null,
      hasMore: false,
      timestamp: 0,
    });

    await createWithSelfAssign();

    expect(cachedIssue().assignees.map((a) => a.login)).toContain("testuser");
    expect((getCache(updatedKey)?.items[0] as Issue).assignees.map((a) => a.login)).toContain(
      "testuser"
    );
  });

  it("does not assign or mutate the cache when self-assign is disabled", async () => {
    mockAssignWorktreeToSelf = false;
    seedIssueCache(makeIssue());

    await createWithSelfAssign();

    expect(mockAssignIssue).not.toHaveBeenCalled();
    expect(cachedIssue().assignees).toHaveLength(0);
    expect(getGeneration(ISSUE_CACHE_KEY)).toBe(0);
  });

  it("skips the assign flow when the selected issue already lists the current user", async () => {
    seedIssueCache(makeIssue());

    renderDialog({
      initialIssue: makeIssue({
        assignees: [{ login: "testuser", avatarUrl: undefined, rawData: null }],
      }),
    });
    await advanceTimersGradually(500);
    const branchInput = screen.getByTestId("branch-name-input");
    await act(async () => {
      fireEvent.change(branchInput, { target: { value: "feature/fix-thing" } });
    });
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mockAssignIssue).not.toHaveBeenCalled();
    expect(getGeneration(ISSUE_CACHE_KEY)).toBe(0);
  });
});

describe("NewWorktreeDialog — recipe scope visibility (#11510)", () => {
  const GLOBAL_WORK = { id: "global-work", name: "Work", terminals: [], createdAt: 0 };
  const SHADOWED_WORK = {
    id: "project-work",
    name: "Work",
    projectId: "project-1",
    shadowedBy: "Work",
    terminals: [],
    createdAt: 0,
  };
  const WORKTREE_ONLY = {
    id: "wt-scoped",
    name: "Scoped",
    projectId: "project-1",
    worktreeId: "wt-1",
    terminals: [],
    createdAt: 0,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    recipePickerCalls.last = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
    recipeFixtures.recipes = [];
    projectSettingsFixture.value = null;
  });

  it("keeps a shadowed recipe in the picker list instead of hiding it", async () => {
    recipeFixtures.recipes = [GLOBAL_WORK, SHADOWED_WORK, WORKTREE_ONLY];

    renderDialog();
    await advanceTimersGradually(500);

    const listed = (recipePickerCalls.last?.startingLayoutRecipes ?? []) as { id: string }[];
    expect(listed.map((r) => r.id)).toEqual(["global-work", "project-work"]);
  });

  it("does not promote a shadowed recipe to the implicit default", async () => {
    // A shadowed recipe never runs its own terminals, so RecipesTab reports the
    // pinned default as unavailable. The picker has to agree rather than
    // silently marking the losing row "(default)".
    recipeFixtures.recipes = [SHADOWED_WORK];
    projectSettingsFixture.value = { defaultWorktreeRecipeId: "project-work" };

    renderDialog();
    await advanceTimersGradually(500);

    // Assert the call happened first — a bare optional chain would also pass if
    // the picker were never invoked at all.
    expect(recipePickerCalls.last).not.toBeNull();
    expect(recipePickerCalls.last?.defaultRecipeId).toBeUndefined();
  });

  it("still forwards an unshadowed pinned default", async () => {
    recipeFixtures.recipes = [GLOBAL_WORK];
    projectSettingsFixture.value = { defaultWorktreeRecipeId: "global-work" };

    renderDialog();
    await advanceTimersGradually(500);

    expect(recipePickerCalls.last?.defaultRecipeId).toBe("global-work");
  });
});

describe("NewWorktreeDialog — environment picker with a saved local key", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
    projectSettingsFixture.value = null;
  });

  it("hides the Environment row when local is the only saved environment", async () => {
    projectSettingsFixture.value = { resourceEnvironments: { local: {} } };

    renderDialog();
    await advanceTimersGradually(500);

    expect(screen.queryByRole("radiogroup", { name: "Environment" })).toBeNull();
    expect(screen.queryByText("Environment", { exact: true })).toBeNull();
  });

  it("offers Local once beside the usable environments", async () => {
    projectSettingsFixture.value = { resourceEnvironments: { local: {}, staging: {} } };

    renderDialog();
    await advanceTimersGradually(500);

    const group = screen.getByRole("radiogroup", { name: "Environment" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.textContent?.trim())).toEqual(["Local", "staging"]);
  });
});

describe("NewWorktreeDialog — in-use base branch selection", () => {
  // `main` is in use by `main-wt` via mockWorktreeDataMap. Make `develop` the
  // current branch so it wins deriveDefaultBaseBranch — otherwise `main` is
  // already the default and clicking it would change nothing observable.
  const BRANCHES_WITH_DEVELOP_CURRENT: BranchInfo[] = TEST_BRANCHES.map((b) => ({
    ...b,
    current: b.name === "develop",
  }));

  const IN_USE_BRANCH = "main";

  function baseBranchLabel(): string {
    return document.getElementById("base-branch")?.textContent ?? "";
  }

  /** Match on the row's label span so `main` never resolves to `origin/main`. */
  function baseBranchOption(label: string): HTMLElement {
    const list = document.getElementById("branch-list");
    if (!list) throw new Error("base-branch listbox not rendered");
    const row = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.querySelector("span")?.textContent === label
    );
    if (!row) throw new Error(`no base-branch row labelled "${label}"`);
    return row;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(BRANCHES_WITH_DEVELOP_CURRENT);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/test" },
    });
    mockGetCurrentUser.mockResolvedValue(null);
    mockAssignIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  it("selects an in-use branch as the base without closing the dialog or switching worktrees", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    expect(baseBranchLabel()).toBe("develop (current)");

    const row = baseBranchOption(IN_USE_BRANCH);
    expect(row.querySelector("[data-in-use]")).not.toBeNull();

    await act(async () => {
      fireEvent.click(row);
    });

    // Exact, not substring: `toContain("main")` would also accept `origin/main`.
    expect(baseBranchLabel()).toBe(IN_USE_BRANCH);
    // `aria-current`, not `aria-selected`: the latter tracks the keyboard cursor,
    // which sits on row 0 regardless, so it would pass without a selection.
    expect(baseBranchOption(IN_USE_BRANCH).getAttribute("aria-current")).toBe("true");
    expect(onClose).not.toHaveBeenCalled();
    expect(mockDispatch.mock.calls.map((c) => c[0])).not.toContain("worktree.setActive");
  });

  it("reaches the same selection with Enter as with a click", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    // selectedIndex starts at 0, so Enter targets whichever row leads the list.
    expect(baseBranchOption(IN_USE_BRANCH).getAttribute("data-option-index")).toBe("0");

    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText("Search base branches"), { key: "Enter" });
    });

    expect(baseBranchLabel()).toBe(IN_USE_BRANCH);
    expect(onClose).not.toHaveBeenCalled();
    expect(mockDispatch.mock.calls.map((c) => c[0])).not.toContain("worktree.setActive");
  });

  it("preserves a typed branch name across an in-use base-branch selection", async () => {
    // renderDialog() pins isOpen={true}, so it can never unmount and any
    // "still mounted"/"input survived" assertion against it passes even with the
    // bug present. Drive `isOpen` from onClose so the close actually unmounts.
    function ControlledDialog() {
      const [open, setOpen] = useState(true);
      return open ? (
        <NewWorktreeDialog isOpen onClose={() => setOpen(false)} rootPath="/test/root" />
      ) : null;
    }

    render(<ControlledDialog />);
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/keep-me" },
      });
    });
    await advanceTimersGradually(1000);

    await act(async () => {
      fireEvent.click(baseBranchOption(IN_USE_BRANCH));
    });

    expect(screen.queryByTestId("new-worktree-dialog")).not.toBeNull();
    expect(screen.getByTestId<HTMLInputElement>("branch-name-input").value).toBe("feature/keep-me");
  });
});

describe("NewWorktreeDialog — deferred branch auto-resolve", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name === "feature/terrain" ? "feature/terrain-2" : name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockResolvedValue({
      ok: true,
      result: { worktreeId: "new-wt-id", branch: "feature/test" },
    });
    mockGetCurrentUser.mockResolvedValue(null);
    mockAssignIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function typeBranch(value: string) {
    const branchInput = screen.getByTestId("branch-name-input") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(branchInput, { target: { value } });
    });
    await advanceTimersGradually(500);
    return branchInput;
  }

  it("leaves the typed name in place while flagging the conflict", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/terrain");

    expect(branchInput.value).toBe("feature/terrain");
    expect(screen.getByText(/renamed to avoid a conflict/i)).toBeDefined();
  });

  it("does not clobber characters typed past the conflicting prefix", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/terrain");
    // Resume typing from whatever the field actually holds. Replacing the value
    // outright would mask a rewrite, since it overwrites the damage too.
    await typeBranch(`${branchInput.value}-shadows`);

    expect(branchInput.value).toBe("feature/terrain-shadows");
    expect(screen.queryByText(/renamed to avoid a conflict/i)).toBeNull();
  });

  it("applies the auto-incremented name on blur without re-checking or disabling Create", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/terrain");
    const pathInput = screen.getByTestId("worktree-path-input") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(pathInput, { target: { value: "/custom/path" } });
    });
    mockGetAvailableBranch.mockClear();
    mockGetDefaultPath.mockClear();

    await act(async () => {
      fireEvent.blur(branchInput);
    });

    expect(branchInput.value).toBe("feature/terrain-2");
    // Skipping the re-check is what keeps a hand-edited path from being
    // regenerated out from under the user.
    expect(pathInput.value).toBe("/custom/path");
    // Re-checking a name we already know is free would re-disable Create in the
    // gap between the blur and the click that caused it, swallowing the click.
    const createButton = screen.getByTestId("create-worktree-button") as HTMLButtonElement;
    expect(createButton.getAttribute("aria-disabled")).toBeNull();

    await advanceTimersGradually(500);
    expect(mockGetAvailableBranch).not.toHaveBeenCalled();
    expect(mockGetDefaultPath).not.toHaveBeenCalled();
  });

  it("creates the auto-incremented branch when Create follows a blur", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/terrain");
    // The rewrite must be the blur's doing, not the debounce's.
    expect(branchInput.value).toBe("feature/terrain");

    await act(async () => {
      fireEvent.blur(branchInput);
    });
    expect(branchInput.value).toBe("feature/terrain-2");

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mockAddPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/terrain",
      expect.objectContaining({ branch: "feature/terrain-2" })
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      "worktree.create",
      expect.objectContaining({
        options: expect.objectContaining({ newBranch: "feature/terrain-2" }),
      }),
      expect.anything()
    );
  });

  it("creates the auto-incremented branch when Create fires without a blur", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/terrain");
    // The field still holds what was typed — Create has to resolve it itself.
    expect(branchInput.value).toBe("feature/terrain");

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "worktree.create",
      expect.objectContaining({
        options: expect.objectContaining({ newBranch: "feature/terrain-2" }),
      }),
      expect.anything()
    );
  });

  it("offers another host the auto-incremented branch, as local Create names it", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/terrain");
    expect(branchInput.value).toBe("feature/terrain");

    let draft: unknown = null;
    await act(async () => {
      draft = placement.getDraft?.() ?? null;
    });
    expect(draft).toMatchObject({ newBranch: "feature/terrain-2", useExistingBranch: false });
  });

  it("creates the typed name when no conflict was detected", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    const branchInput = await typeBranch("feature/canyon");
    await act(async () => {
      fireEvent.blur(branchInput);
    });
    // Blur leaves an unconflicted name untouched.
    expect(branchInput.value).toBe("feature/canyon");

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "worktree.create",
      expect.objectContaining({
        options: expect.objectContaining({ newBranch: "feature/canyon" }),
      }),
      expect.anything()
    );
  });
});

describe("NewWorktreeDialog — first agent and prompt (#12796)", () => {
  const PROMPT = "SENTINEL-PROMPT fix the login bug";

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockDispatch.mockImplementation(async (actionId: string) => {
      switch (actionId) {
        case "worktree.create":
          return { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } };
        case "worktree.waitUntilReady":
          return {
            ok: true,
            result: {
              worktreeId: "new-wt-id",
              setupState: "ready",
              stage: null,
              error: null,
              timedOut: false,
            },
          };
        case "agent.launch":
          return { ok: true, result: { launched: true, terminalId: "t-1" } };
        default:
          return { ok: true, result: undefined };
      }
    });
  });

  afterEach(() => {
    firstAgentFixtures.lastAgentByProject = {};
    recipePickerCalls.selected = null;
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function nameBranch() {
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
  }

  async function pickClaudeAndType(prompt: string) {
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId("first-agent-prompt"), { target: { value: prompt } });
    });
  }

  async function submit() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  function actionCalls(actionId: string) {
    return mockDispatch.mock.calls.filter(([id]) => id === actionId);
  }

  it("hides the prompt until an agent is picked", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    expect(screen.queryByTestId("first-agent-prompt")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });

    expect(screen.getByTestId("first-agent-prompt")).toBeDefined();
  });

  it("preselects the project's remembered agent", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    renderDialog();
    await advanceTimersGradually(500);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("claude");
  });

  it("ignores a remembered agent that is no longer available", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": "gone-agent" };
    renderDialog();
    await advanceTimersGradually(500);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("");
    expect(screen.queryByTestId("first-agent-prompt")).toBeNull();
  });

  it("restores a Retry's agent and prompt", async () => {
    renderDialog({ restoreDraft: retryDraft({ agentId: "claude", prompt: PROMPT }) });
    await advanceTimersGradually(500);
    expect(screen.getByDisplayValue(PROMPT).getAttribute("data-testid")).toBe("first-agent-prompt");
  });

  it("keeps a Retry's explicit No agent over the remembered agent", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    renderDialog({ restoreDraft: retryDraft({ agentId: null, prompt: "" }) });
    await advanceTimersGradually(500);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("");
  });

  it("launches the agent once, after setup is ready, with the exact prompt", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);
    await nameBranch();
    await pickClaudeAndType(PROMPT);
    await submit();

    expect(onClose).toHaveBeenCalled();
    expect(mockAddPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/test",
      expect.objectContaining({ branch: "feature/test", agentId: "claude", prompt: PROMPT })
    );
    const launches = actionCalls("agent.launch");
    expect(launches).toEqual([
      [
        "agent.launch",
        {
          agentId: "claude",
          worktreeId: "new-wt-id",
          cwd: "/test/root-worktrees/feature/test",
          prompt: PROMPT,
        },
        { source: "user" },
      ],
    ]);
    const order = mockDispatch.mock.calls.map(([id]) => id);
    expect(order.indexOf("worktree.waitUntilReady")).toBeGreaterThan(
      order.indexOf("worktree.create")
    );
    expect(order.indexOf("agent.launch")).toBeGreaterThan(order.indexOf("worktree.waitUntilReady"));
    expect(JSON.stringify(mockNotify.mock.calls)).not.toContain("SENTINEL");
  });

  it("does not wait on setup or launch anything when no agent is picked", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await submit();

    expect(actionCalls("worktree.create")).toHaveLength(1);
    expect(actionCalls("worktree.waitUntilReady")).toHaveLength(0);
    expect(actionCalls("agent.launch")).toHaveLength(0);
  });

  it("runs a recipe that starts an agent only once setup reports ready (#13807)", async () => {
    recipePickerCalls.selected = {
      id: "r1",
      name: "Agent recipe",
      terminals: [{ type: "claude" }],
    };
    const runRecipe = vi.mocked(useRecipeStore((s) => s.runRecipeWithResults));
    runRecipe.mockResolvedValue({ spawned: [], failed: [] });
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    mockDispatch.mockImplementation(async (actionId: string) => {
      if (actionId === "worktree.create") {
        return { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } };
      }
      if (actionId === "worktree.waitUntilReady") {
        await ready;
        return {
          ok: true,
          result: {
            worktreeId: "new-wt-id",
            setupState: "ready",
            stage: null,
            error: null,
            timedOut: false,
          },
        };
      }
      return { ok: true, result: undefined };
    });
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await submit();

    expect(actionCalls("worktree.waitUntilReady")).toHaveLength(1);
    expect(runRecipe).not.toHaveBeenCalled();

    await act(async () => {
      markReady();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(runRecipe).toHaveBeenCalledTimes(1);
    expect(mockNotify.mock.calls.some(([payload]) => /recipe/i.test(payload.title ?? ""))).toBe(
      false
    );
  });

  it("runs and retries a recipe with a provider issue's key and title (#16381)", async () => {
    recipePickerCalls.selected = {
      id: "r1",
      name: "Shell recipe",
      terminals: [{ type: "terminal" }],
    };
    const runRecipe = vi.mocked(useRecipeStore((s) => s.runRecipeWithResults));
    runRecipe.mockRejectedValueOnce(new Error("panel limit")).mockResolvedValue({
      spawned: [],
      failed: [],
    });
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } }
        : { ok: true, result: undefined }
    );
    renderDialog({
      initialIssue: {
        number: 4019283746519283,
        title: "Fix the login race",
        body: "",
        state: "open",
        rawState: "Todo",
        url: "https://linear.app/acme/issue/ENG-42",
        assignees: [],
        labels: [],
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
        providerId: "linear",
        key: "ENG-42",
      },
    });
    await advanceTimersGradually(500);
    await nameBranch();
    await submit();

    expect(runRecipe).toHaveBeenCalledTimes(1);
    const context = runRecipe.mock.calls[0]![3];
    expect(context).toEqual({
      issueNumber: 4019283746519283,
      issueKey: "ENG-42",
      issueTitle: "Fix the login race",
      prNumber: undefined,
      worktreePath: "/test/root-worktrees/feature/test",
      branchName: "feature/test",
    });
    const retry = mockNotify.mock.calls
      .flatMap(([payload]) => payload.actions ?? [])
      .find((action) => action.label === "Retry recipe");
    await act(async () => {
      retry!.onClick();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runRecipe).toHaveBeenCalledTimes(2);
    expect(runRecipe.mock.calls[1]![3]).toEqual(context);
  });

  it("hands back a recipe that starts an agent when setup is waiting for approval", async () => {
    recipePickerCalls.selected = {
      id: "r1",
      name: "Agent recipe",
      terminals: [{ type: "claude" }],
    };
    const runRecipe = vi.mocked(useRecipeStore((s) => s.runRecipeWithResults));
    mockDispatch.mockImplementation(async (actionId: string) => {
      if (actionId === "worktree.create") {
        return { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } };
      }
      if (actionId === "worktree.waitUntilReady") {
        return {
          ok: true,
          result: {
            worktreeId: "new-wt-id",
            setupState: "needs-approval",
            stage: "plugin-steps",
            error: null,
            timedOut: false,
          },
        };
      }
      return { ok: true, result: undefined };
    });
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await submit();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(runRecipe).not.toHaveBeenCalled();
    expect(
      mockNotify.mock.calls.find(([payload]) => payload.title === "Recipe not started")
    ).toBeDefined();
  });

  function settleSetupAs(setupState: string) {
    mockDispatch.mockImplementation(async (actionId: string) => {
      switch (actionId) {
        case "worktree.create":
          return { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } };
        case "worktree.waitUntilReady":
          return {
            ok: true,
            result: {
              worktreeId: "new-wt-id",
              setupState,
              stage: "setup-script",
              error: "Command exited with code 1",
              timedOut: false,
            },
          };
        case "agent.launch":
          return { ok: true, result: { launched: true, terminalId: "t-1" } };
        default:
          return { ok: true, result: undefined };
      }
    });
  }

  function notStartedBars() {
    return mockNotify.mock.calls.filter(
      ([payload]) => payload.title === "Recipe not started" || payload.title === "Agent not started"
    );
  }

  it.each(["failed", "timed-out"])(
    "hands a recipe that starts an agent to the runner once after setup ends %s (#16242)",
    async (setupState) => {
      recipePickerCalls.selected = {
        id: "r1",
        name: "Agent recipe",
        terminals: [{ type: "claude" }, { type: "terminal" }],
      };
      const runRecipe = vi.mocked(useRecipeStore((s) => s.runRecipeWithResults));
      runRecipe.mockResolvedValue({ spawned: [], failed: [] });
      settleSetupAs(setupState);
      renderDialog();
      await advanceTimersGradually(500);
      await nameBranch();
      await submit();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(actionCalls("worktree.waitUntilReady")).toHaveLength(1);
      expect(runRecipe).toHaveBeenCalledTimes(1);
      expect(runRecipe).toHaveBeenCalledWith(
        "r1",
        "/test/root-worktrees/feature/test",
        "new-wt-id",
        expect.objectContaining({ branchName: "feature/test" })
      );
      expect(notStartedBars()).toEqual([]);
    }
  );

  it.each(["failed", "timed-out"])(
    "starts the picked agent with its prompt after setup ends %s (#16242)",
    async (setupState) => {
      settleSetupAs(setupState);
      renderDialog();
      await advanceTimersGradually(500);
      await nameBranch();
      await pickClaudeAndType(PROMPT);
      await submit();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(actionCalls("agent.launch")).toEqual([
        [
          "agent.launch",
          {
            agentId: "claude",
            worktreeId: "new-wt-id",
            cwd: "/test/root-worktrees/feature/test",
            prompt: PROMPT,
          },
          { source: "user" },
        ],
      ]);
      expect(notStartedBars()).toEqual([]);
    }
  );

  it("runs a recipe with no agent straight away, without waiting on setup", async () => {
    recipePickerCalls.selected = { id: "r2", name: "Shells", terminals: [{ type: "terminal" }] };
    const runRecipe = vi.mocked(useRecipeStore((s) => s.runRecipeWithResults));
    runRecipe.mockResolvedValue({ spawned: [], failed: [] });
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await submit();

    expect(runRecipe).toHaveBeenCalledTimes(1);
    expect(actionCalls("worktree.waitUntilReady")).toHaveLength(0);
  });

  it("hands the agent back instead of starting a second one when the recipe starts an agent", async () => {
    recipePickerCalls.selected = {
      id: "r1",
      name: "Agent recipe",
      terminals: [{ type: "claude" }],
    };
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    expect(screen.getByText(/This recipe already starts an agent/)).toBeDefined();
    // An empty prompt that could never be sent isn't offered at all.
    expect(screen.queryByTestId("first-agent-prompt")).toBeNull();
    await submit();

    expect(actionCalls("agent.launch")).toHaveLength(0);
    const handedBack = mockNotify.mock.calls.find(
      ([payload]) => payload.title === "Agent not started"
    );
    expect(handedBack).toBeDefined();
    expect(JSON.stringify(handedBack)).not.toContain("SENTINEL");
  });
});

describe("NewWorktreeDialog — a path the user chose (#16891)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/two" } }
        : { ok: true, result: undefined }
    );
    mockGetCurrentUser.mockResolvedValue(null);
  });

  afterEach(() => {
    placement.getDraft = null;
    placement.onCommitChange = null;
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function typeBranch(value: string) {
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), { target: { value } });
    });
    await advanceTimersGradually(500);
  }

  const pathInput = () => screen.getByTestId("worktree-path-input") as HTMLInputElement;

  async function createAndReadPath() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const call = mockDispatch.mock.calls.find(([id]) => id === "worktree.create");
    return (call?.[1] as { options: { path: string; newBranch: string } } | undefined)?.options;
  }

  it("keeps a typed path through a later branch edit and creates there", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await typeBranch("feature/one");
    expect(pathInput().value).toBe("/test/root-worktrees/feature/one");

    await act(async () => {
      fireEvent.change(pathInput(), { target: { value: "/custom/place" } });
    });
    await typeBranch("feature/two");

    expect(mockGetAvailableBranch).toHaveBeenLastCalledWith("/test/root", "feature/two");
    expect(mockGetDefaultPath).toHaveBeenLastCalledWith("/test/root", "feature/two");
    expect(pathInput().value).toBe("/custom/place");
    expect(await createAndReadPath()).toMatchObject({
      newBranch: "feature/two",
      path: "/custom/place",
    });
    // Created, the form starts over: the next name gets a suggestion again.
    expect(pathInput().value).toBe("");
  });

  it("keeps a browsed path the same way", async () => {
    const createOnly = mockDispatch.getMockImplementation()!;
    mockDispatch.mockImplementation(async (actionId: string, ...rest: unknown[]) =>
      actionId === "project.openDialog"
        ? { ok: true, result: "/picked/place" }
        : createOnly(actionId, ...rest)
    );
    renderDialog();
    await advanceTimersGradually(500);
    await typeBranch("feature/one");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Browse for a worktree directory" }));
    });
    expect(pathInput().value).toBe("/picked/place");
    await typeBranch("feature/two");

    expect(mockGetDefaultPath).toHaveBeenLastCalledWith("/test/root", "feature/two");
    expect(pathInput().value).toBe("/picked/place");
    expect(await createAndReadPath()).toMatchObject({ path: "/picked/place" });
  });

  it("clears a suggested path along with the branch name", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await typeBranch("feature/one");
    expect(pathInput().value).toBe("/test/root-worktrees/feature/one");

    await typeBranch("");
    expect(pathInput().value).toBe("");
  });
});

describe("NewWorktreeDialog — creating on another host (#14991)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
  });

  afterEach(() => {
    recipePickerCalls.selected = null;
    placement.onCommitChange = null;
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function nameBranch() {
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/placed" },
      });
    });
    await advanceTimersGradually(500);
  }

  /** What the row hands the dialog for another host; null for this window's own. */
  async function chooseHost(hostName: string | null, overrides: Record<string, unknown> = {}) {
    const submit = vi.fn();
    await act(async () => {
      placement.onCommitChange?.(
        hostName === null
          ? null
          : {
              hostId: hostName,
              hostName,
              homeName: "This Mac",
              status: "idle",
              unavailable: null,
              relativePath: "../root-worktrees/feature-placed",
              submit,
              ...overrides,
            }
      );
    });
    return submit;
  }

  it("creates on the chosen host with an emptied path, and asks for one again back on this host", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await act(async () => {
      fireEvent.change(screen.getByTestId("worktree-path-input"), { target: { value: "" } });
    });
    // The row's submit asks the dialog for its draft, as the real one does.
    const drafts: unknown[] = [];
    await chooseHost("studio-02", {
      relativePath: null,
      submit: () => drafts.push(placement.getDraft!()),
    });

    expect(screen.queryByTestId("worktree-path-input")).toBeNull();
    expect(screen.getByTestId("placed-worktree-path").textContent).toBe(
      "Where studio-02 puts new worktrees"
    );
    const primary = screen.getByTestId("create-worktree-button");
    expect(primary.getAttribute("aria-disabled")).toBeNull();
    await act(async () => {
      fireEvent.click(primary);
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    });
    expect(drafts).toEqual([
      expect.objectContaining({ newBranch: "feature/placed", path: "" }),
      expect.objectContaining({ newBranch: "feature/placed", path: "" }),
    ]);
    expect(screen.queryByText("Please enter a worktree path")).toBeNull();

    await chooseHost(null);
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    expect(screen.getByRole("alert").textContent).toContain("Please enter a worktree path");
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "worktree.create",
      expect.anything(),
      expect.anything()
    );
  });

  it("widens the host label cap only when the summary has moved above the buttons", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await chooseHost("studio-02");
    const label = () => screen.getByTestId("create-worktree-button").querySelector("span.truncate");
    expect(label()?.className).toContain("max-w-60");
    await chooseHost("Greg's Mac Studio (build-west)");
    expect(label()?.className).toContain("max-w-96");
  });

  it("makes its one primary create on the chosen host, by click and by Cmd+Enter", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    const submit = await chooseHost("studio-02");

    const primary = screen.getByTestId("create-worktree-button");
    expect(primary.textContent).toContain("Create on studio-02");
    expect(primary.getAttribute("aria-disabled")).toBeNull();
    expect(screen.getByTestId("placed-worktree-path").textContent).toBe(
      "../root-worktrees/feature-placedBeside the project on studio-02"
    );

    await act(async () => {
      fireEvent.click(primary, { metaKey: true });
    });
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ metaKey: true }));
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    });
    expect(submit).toHaveBeenCalledTimes(2);
    // The keyboard chord carries no click: this window, not a new one.
    expect(submit).toHaveBeenLastCalledWith(undefined);
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "worktree.create",
      expect.anything(),
      expect.anything()
    );
  });

  it("holds the primary with the reason while the chosen host can't take it", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    const submit = await chooseHost("studio-02", { unavailable: "Not connected" });

    const primary = screen.getByTestId("create-worktree-button");
    expect(primary.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(primary.getAttribute("aria-describedby")!);
    expect(reason?.textContent).toBe("studio-02: Not connected");
    await act(async () => {
      fireEvent.click(primary);
    });
    expect(submit).not.toHaveBeenCalled();
  });

  function draft(): { recipeId?: string | null } | null {
    let value: { recipeId?: string | null } | null = null;
    act(() => {
      value = (placement.getDraft?.() ?? null) as { recipeId?: string | null } | null;
    });
    return value;
  }

  it("turns off the setup another host won't apply, says so, and keeps it for this host", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId("first-agent-prompt"), {
        target: { value: "fix the login bug" },
      });
    });
    expect(screen.queryByTestId("placement-setup-note")).toBeNull();

    await chooseHost("studio-02");
    expect(screen.getByTestId("placement-setup-note").textContent).toBe(
      "The agent and prompt are off on studio-02. Your choices are kept for This Mac."
    );
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-disabled")).toBe("true");
    const prompt = screen.getByTestId("first-agent-prompt") as HTMLTextAreaElement;
    expect(prompt.disabled).toBe(true);
    expect(prompt.value).toBe("fix the login bug");

    await chooseHost(null);
    expect(screen.queryByTestId("placement-setup-note")).toBeNull();
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-disabled")).toBeNull();
    expect((screen.getByTestId("first-agent-prompt") as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("claude");
  });

  it("says a recipe kept on this host won't run there, and doesn't send it", async () => {
    recipePickerCalls.selected = { id: "personal-setup", name: "Setup", terminals: [] };
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await chooseHost("studio-02");

    expect(screen.getByTestId("placed-recipe-note").textContent).toBe(
      "studio-02 runs only team recipes. Setup is kept for This Mac."
    );
    expect(draft()).toMatchObject({ recipeId: null });
  });

  it("doesn't take a plugin's recipe for a team one, whatever its id (#14991)", async () => {
    recipePickerCalls.selected = {
      id: "inrepo-acme.tools.setup",
      name: "Setup",
      terminals: [],
      origin: { kind: "plugin", pluginId: "inrepo-acme.tools", contributionId: "setup" },
    } as typeof recipePickerCalls.selected;
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await chooseHost("studio-02");

    expect(screen.getByTestId("placed-recipe-note").textContent).toBe(
      "studio-02 runs only team recipes. Setup is kept for This Mac."
    );
    expect(draft()).toMatchObject({ recipeId: null });
  });

  it("sends a team recipe, saying it runs only if that host's copy has it", async () => {
    recipePickerCalls.selected = {
      id: "0f9c1e5a-team",
      name: "Setup",
      terminals: [],
      scope: "inrepo",
    } as typeof recipePickerCalls.selected;
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await chooseHost("studio-02");

    expect(screen.getByTestId("placed-recipe-note").textContent).toBe(
      "Runs only if studio-02's copy of the repository has this recipe"
    );
    expect(draft()).toMatchObject({ recipeId: "0f9c1e5a-team" });
  });

  it("says a cloned layout won't be made there, even when it was only the default", async () => {
    // No saved recipes and no agent: on this host the Recipe row stays hidden.
    recipePickerCalls.selected = { id: CLONE_LAYOUT_ID, name: "", terminals: [] };
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    expect(screen.queryByTestId("placed-recipe-note")).toBeNull();

    await chooseHost("studio-02");
    expect(screen.getByTestId("placed-recipe-note").textContent).toBe(
      "studio-02 can't clone this window's layout. Clone current layout is kept for This Mac."
    );
    expect(draft()).toMatchObject({ recipeId: null });
  });
});

describe("NewWorktreeDialog — remembered setup on discard (#14996)", () => {
  const WORK = { id: "global-work", name: "Work", terminals: [], createdAt: 0 };

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } }
        : { ok: true, result: undefined }
    );
  });

  afterEach(() => {
    firstAgentFixtures.lastAgentByProject = {};
    recipePickerCalls.selected = null;
    recipeFixtures.recipes = [];
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function pickAgent() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
  }

  async function pickWorkRecipe() {
    // Options run clone layout, no layout, then the saved recipes in order.
    await act(async () => {
      fireEvent.click(document.getElementById("recipe-selector-option-2")!);
    });
  }

  async function cancel() {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
  }

  it("closes straight away when nothing was changed", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    await cancel();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull();
  });

  it("asks before discarding a changed agent, and keeps the remembered one", async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    await pickAgent();
    await cancel();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockSetLastAgent).not.toHaveBeenCalled();
  });

  it("keeps the remembered recipe when a recipe pick is discarded", async () => {
    recipeFixtures.recipes = [WORK];
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    await pickWorkRecipe();
    await cancel();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
  });

  it("remembers the picked recipe and agent once the worktree is created", async () => {
    recipeFixtures.recipes = [WORK];
    recipePickerCalls.selected = { id: CLONE_LAYOUT_ID, name: "", terminals: [] };
    renderDialog();
    await advanceTimersGradually(500);

    await pickWorkRecipe();
    await pickAgent();
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
    expect(mockSetLastAgent).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });

    expect(mockSetLastRecipe.mock.calls).toEqual([["test-project", "global-work"]]);
    expect(mockSetLastAgent.mock.calls).toEqual([["test-project", "claude"]]);
  });

  it("writes nothing when Create stops at validation", async () => {
    recipeFixtures.recipes = [WORK];
    recipePickerCalls.selected = WORK;
    const onClose = vi.fn();
    renderDialog({ onClose });
    await advanceTimersGradually(500);

    await pickWorkRecipe();
    await pickAgent();
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
    expect(mockSetLastAgent).not.toHaveBeenCalled();
  });

  it("doesn't pin a setup the user never picked as the remembered one", async () => {
    recipeFixtures.recipes = [WORK];
    recipePickerCalls.selected = WORK;
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    renderDialog();
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });

    expect(mockAddPendingCreation).toHaveBeenCalled();
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
    expect(mockSetLastAgent).not.toHaveBeenCalled();
  });
});

describe("NewWorktreeDialog — setup remembered per opening (#16283)", () => {
  const WORK = { id: "global-work", name: "Work", terminals: [], createdAt: 0 };
  const ISSUE: Issue = {
    number: 42,
    title: "Fix the thing",
    body: "",
    state: "open",
    rawState: "open",
    url: "https://example.com/issues/42",
    assignees: [],
    labels: [],
    createdAt: 0,
    updatedAt: 0,
    rawData: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } }
        : { ok: true, result: undefined }
    );
    // A bare create last used Claude and no recipe; an issue create a recipe
    // and no agent.
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    firstAgentFixtures.lastRecipeByProject = { "test-project": null };
    firstAgentFixtures.lastIssueAgentByProject = { "test-project": null };
    firstAgentFixtures.lastIssueRecipeByProject = { "test-project": "global-work" };
  });

  afterEach(() => {
    firstAgentFixtures.lastAgentByProject = {};
    firstAgentFixtures.lastRecipeByProject = {};
    firstAgentFixtures.lastIssueAgentByProject = {};
    firstAgentFixtures.lastIssueRecipeByProject = {};
    recipePickerCalls.selected = null;
    recipeFixtures.recipes = [];
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function createWithAgentAndRecipe() {
    await act(async () => {
      fireEvent.click(document.getElementById("recipe-selector-option-2")!);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
  }

  it("seeds a bare create from the last bare create", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("claude");
    expect(recipePickerCalls.last?.lastSelectedWorktreeRecipeId).toBeNull();
    expect(recipePickerCalls.last?.setLastSelectedWorktreeRecipeIdByProject).toBe(
      mockSetLastRecipe
    );
  });

  it("seeds a create from an issue from the last create from an issue", async () => {
    renderDialog({ initialIssue: ISSUE });
    await advanceTimersGradually(500);

    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("");
    expect(recipePickerCalls.last?.lastSelectedWorktreeRecipeId).toBe("global-work");
    expect(recipePickerCalls.last?.setLastSelectedWorktreeRecipeIdByProject).toBe(
      mockSetLastIssueRecipe
    );
  });

  it("seeds each opening from its own memory when the setups are swapped", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": null, other: "claude" };
    firstAgentFixtures.lastRecipeByProject = { "test-project": "global-work", other: null };
    firstAgentFixtures.lastIssueAgentByProject = { "test-project": "claude", other: null };
    firstAgentFixtures.lastIssueRecipeByProject = { "test-project": null, other: "global-work" };

    renderDialog();
    await advanceTimersGradually(500);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("");
    expect(recipePickerCalls.last?.lastSelectedWorktreeRecipeId).toBe("global-work");
    cleanup();

    renderDialog({ initialIssue: ISSUE });
    await advanceTimersGradually(500);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("claude");
    expect(recipePickerCalls.last?.lastSelectedWorktreeRecipeId).toBeNull();
  });

  it("saves an issue create's picks to the issue memory only", async () => {
    recipeFixtures.recipes = [WORK];
    firstAgentFixtures.lastIssueRecipeByProject = { "test-project": "older-recipe" };
    renderDialog({ initialIssue: ISSUE });
    await advanceTimersGradually(500);

    await createWithAgentAndRecipe();

    expect(mockSetLastIssueRecipe.mock.calls).toEqual([["test-project", "global-work"]]);
    expect(mockSetLastIssueAgent.mock.calls).toEqual([["test-project", "claude"]]);
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
    expect(mockSetLastAgent).not.toHaveBeenCalled();
  });

  it("saves a bare create's picks to the bare memory only", async () => {
    recipeFixtures.recipes = [WORK];
    firstAgentFixtures.lastAgentByProject = {};
    renderDialog();
    await advanceTimersGradually(500);

    await createWithAgentAndRecipe();

    expect(mockSetLastRecipe.mock.calls).toEqual([["test-project", "global-work"]]);
    expect(mockSetLastAgent.mock.calls).toEqual([["test-project", "claude"]]);
    expect(mockSetLastIssueRecipe).not.toHaveBeenCalled();
    expect(mockSetLastIssueAgent).not.toHaveBeenCalled();
  });

  it("reseeds from the other opening's memory when the kept-mounted dialog reopens", async () => {
    const { rerender } = render(
      <NewWorktreeDialog isOpen={true} onClose={vi.fn()} rootPath="/test/root" />
    );
    await advanceTimersGradually(500);
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("claude");

    rerender(<NewWorktreeDialog isOpen={false} onClose={vi.fn()} rootPath="/test/root" />);
    rerender(
      <NewWorktreeDialog
        isOpen={true}
        onClose={vi.fn()}
        rootPath="/test/root"
        initialIssue={ISSUE}
      />
    );
    await advanceTimersGradually(500);

    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("");
    expect(recipePickerCalls.last?.lastSelectedWorktreeRecipeId).toBe("global-work");
  });

  it("restores a Retry's agent over an issue create's remembered No agent", async () => {
    renderDialog({
      initialIssue: ISSUE,
      restoreDraft: retryDraft({ issue: ISSUE, agentId: "claude", prompt: "" }),
    });
    await advanceTimersGradually(500);

    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("claude");
  });

  it("remembers nothing in either memory when an issue create is discarded", async () => {
    const onClose = vi.fn();
    renderDialog({ initialIssue: ISSUE, onClose });
    await advanceTimersGradually(500);

    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockSetLastIssueAgent).not.toHaveBeenCalled();
    expect(mockSetLastIssueRecipe).not.toHaveBeenCalled();
    expect(mockSetLastAgent).not.toHaveBeenCalled();
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
  });

  it("keeps a Retry's agent over an issue create's remembered agent", async () => {
    firstAgentFixtures.lastIssueAgentByProject = { "test-project": "claude" };
    renderDialog({
      initialIssue: ISSUE,
      restoreDraft: retryDraft({ issue: ISSUE, agentId: null, prompt: "" }),
    });
    await advanceTimersGradually(500);

    expect(screen.getByTestId("first-agent-picker").getAttribute("data-selected")).toBe("");
  });
});

describe("NewWorktreeDialog — the issue in the first prompt (#16380)", () => {
  const PROMPT = "SENTINEL-PROMPT start with the tests";
  const ISSUE: Issue = {
    number: 42,
    title: "Uploads fail on slow networks",
    body: "ISSUE-BODY the upload times out",
    state: "open",
    rawState: "OPEN",
    url: "https://github.com/acme/app/issues/42",
    assignees: [],
    labels: [{ name: "bug" }],
    createdAt: 0,
    updatedAt: 0,
    rawData: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockGetIssue.mockResolvedValue(ISSUE);
    mockListIssueComments.mockResolvedValue({
      items: [
        {
          id: "1",
          body: "COMMENT-ONE it only happens on 3G",
          url: "",
          author: { login: "ada", rawData: null },
          createdAt: Date.UTC(2026, 10, 1),
          rawData: null,
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    mockDispatch.mockImplementation(async (actionId: string) => {
      switch (actionId) {
        case "worktree.create":
          return { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } };
        case "worktree.waitUntilReady":
          return {
            ok: true,
            result: {
              worktreeId: "new-wt-id",
              setupState: "ready",
              stage: null,
              error: null,
              timedOut: false,
            },
          };
        case "agent.launch":
          return { ok: true, result: { launched: true, terminalId: "t-1" } };
        default:
          return { ok: true, result: undefined };
      }
    });
  });

  afterEach(() => {
    issuePromptPreference.include = false;
    recipePickerCalls.selected = null;
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function openWithClaude(
    props: Partial<React.ComponentProps<typeof NewWorktreeDialog>> = {}
  ) {
    renderDialog({ initialIssue: ISSUE, ...props });
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId("first-agent-prompt"), { target: { value: PROMPT } });
    });
  }

  async function toggleInclude() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("include-issue-in-prompt"));
    });
    await advanceTimersGradually(300);
  }

  async function submit() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await advanceTimersGradually(300);
  }

  function launchedPrompt(): unknown {
    const launch = mockDispatch.mock.calls.find(([id]) => id === "agent.launch");
    const args: unknown = launch?.[1];
    return args !== null && typeof args === "object" && "prompt" in args ? args.prompt : undefined;
  }

  it("offers the issue unchecked, and reads nothing until it is asked for", async () => {
    await openWithClaude();

    const option = screen.getByTestId("include-issue-in-prompt");
    expect(option.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId("issue-prompt-status")).toBeNull();
    expect(mockGetIssue).not.toHaveBeenCalled();

    await submit();
    expect(launchedPrompt()).toBe(PROMPT);
    expect(mockSetIncludeIssueInFirstPrompt).not.toHaveBeenCalled();
  });

  it("doesn't offer the issue without an agent to hand it to", async () => {
    renderDialog({ initialIssue: ISSUE });
    await advanceTimersGradually(500);
    expect(screen.queryByTestId("include-issue-in-prompt")).toBeNull();
  });

  it("shows what will be sent, then sends exactly that ahead of the user's prompt", async () => {
    await openWithClaude();
    await toggleInclude();

    expect(mockGetIssue).toHaveBeenCalledWith("/test/root", 42);
    expect(screen.getByTestId("issue-prompt-status").textContent).toBe(
      "Goes ahead of your prompt, with its newest 1 comment"
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("issue-prompt-preview-toggle"));
    });
    const preview = screen.getByTestId("issue-prompt-preview").textContent ?? "";
    expect(preview).toContain("ISSUE-BODY the upload times out");
    expect(preview).toContain("COMMENT-ONE it only happens on 3G");

    await submit();

    expect(launchedPrompt()).toBe(`${preview}\n\n${PROMPT}`);
    // The Retry draft keeps the user's own words and the choice, not the quote.
    expect(mockAddPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/test",
      expect.objectContaining({ prompt: PROMPT, includeIssue: true })
    );
    expect(mockSetIncludeIssueInFirstPrompt).toHaveBeenCalledWith(true);
    // Never in a notification.
    expect(JSON.stringify(mockNotify.mock.calls)).not.toContain("ISSUE-BODY");
  });

  it("says a failed read won't be sent, and creates with the user's prompt alone", async () => {
    mockGetIssue.mockRejectedValue(new Error("Bad credentials"));
    await openWithClaude();
    await toggleInclude();

    expect(screen.getByTestId("issue-prompt-error").textContent).toContain(
      "Couldn't load #42, so it won't be sent — Bad credentials"
    );

    await submit();
    expect(launchedPrompt()).toBe(PROMPT);
  });

  it("reads again on Retry after a failure", async () => {
    mockGetIssue.mockRejectedValueOnce(new Error("offline"));
    await openWithClaude();
    await toggleInclude();

    await act(async () => {
      fireEvent.click(within(screen.getByTestId("issue-prompt-error")).getByText("Retry"));
    });
    await advanceTimersGradually(300);

    expect(mockGetIssue).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("issue-prompt-error")).toBeNull();
    expect(screen.getByTestId("issue-prompt-status").textContent).toContain(
      "Goes ahead of your prompt"
    );
  });

  it("starts checked when the user chose it before, and remembers turning it off", async () => {
    issuePromptPreference.include = true;
    await openWithClaude();
    await advanceTimersGradually(300);

    expect(screen.getByTestId("include-issue-in-prompt").getAttribute("aria-checked")).toBe("true");
    expect(mockGetIssue).toHaveBeenCalledTimes(1);

    await toggleInclude();
    await submit();

    expect(launchedPrompt()).toBe(PROMPT);
    expect(mockSetIncludeIssueInFirstPrompt).toHaveBeenCalledWith(false);
  });

  it("restores a Retry's choice to include the issue", async () => {
    await openWithClaude({
      restoreDraft: retryDraft({ agentId: "claude", prompt: PROMPT, includeIssue: true }),
    });
    await advanceTimersGradually(300);

    expect(screen.getByTestId("include-issue-in-prompt").getAttribute("aria-checked")).toBe("true");
    expect(mockGetIssue).toHaveBeenCalled();
  });

  it("holds the issue back with the prompt when the recipe starts its own agent", async () => {
    issuePromptPreference.include = true;
    recipePickerCalls.selected = {
      id: "r1",
      name: "Agent recipe",
      terminals: [{ type: "claude" }],
    };
    // A held draft keeps the blocked Prompt row on screen.
    renderDialog({
      initialIssue: ISSUE,
      restoreDraft: retryDraft({ agentId: "claude", prompt: PROMPT, includeIssue: true }),
    });
    await advanceTimersGradually(800);

    const option = screen.getByTestId("include-issue-in-prompt") as HTMLButtonElement;
    expect(option.disabled).toBe(true);
    expect(screen.queryByTestId("issue-prompt-status")).toBeNull();

    await submit();
    // The agent is handed back to start by hand, with the user's prompt only.
    const { notify } = await import("@/lib/notify");
    const handBack = vi
      .mocked(notify)
      .mock.calls.find(([payload]) => payload.action?.label === "Start Claude")?.[0].action;
    expect(handBack).toBeDefined();
    await act(async () => {
      await handBack!.onClick();
    });
    await advanceTimersGradually(300);
    expect(launchedPrompt()).toBe(PROMPT);
  });

  it("holds the issue back when the recipe shown starts an agent but the one run doesn't", async () => {
    issuePromptPreference.include = true;
    // What the dialog shows starts an agent, so the option is off and unseen;
    // a shadowing recipe that runs instead has none, so the agent does start.
    recipePickerCalls.selected = {
      id: "r1",
      name: "Agent recipe",
      terminals: [{ type: "claude" }],
    };
    const shells = {
      id: "r1",
      name: "Team recipe",
      terminals: [{ type: "terminal" }],
      createdAt: 0,
    };
    const getState = useRecipeStore.getState;
    const spy = vi.spyOn(useRecipeStore, "getState").mockImplementation(() => ({
      ...getState(),
      getRecipeById: () => shells,
    }));
    try {
      renderDialog({
        initialIssue: ISSUE,
        restoreDraft: retryDraft({ agentId: "claude", prompt: PROMPT, includeIssue: true }),
      });
      await advanceTimersGradually(800);
      await submit();

      expect(launchedPrompt()).toBe(PROMPT);
      expect(mockGetIssue).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("asks before discarding a changed choice", async () => {
    // The remembered agent is preselected, so the choice is the only change.
    firstAgentFixtures.lastIssueAgentByProject = { "test-project": "claude" };
    const onClose = vi.fn();
    try {
      renderDialog({ initialIssue: ISSUE, onClose });
      await advanceTimersGradually(500);
      await toggleInclude();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      });

      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Discard changes" })).toBeDefined();
    } finally {
      firstAgentFixtures.lastIssueAgentByProject = {};
    }
  });

  it("doesn't remember a choice made where the option wasn't shown", async () => {
    issuePromptPreference.include = true;
    // A Retry without an agent: no option, so its stored `false` isn't a choice.
    renderDialog({
      initialIssue: ISSUE,
      restoreDraft: retryDraft({ agentId: null, prompt: "", includeIssue: false }),
    });
    await advanceTimersGradually(800);
    await submit();
    expect(mockDispatch.mock.calls.some(([id]) => id === "worktree.create")).toBe(true);

    cleanup();
    // Nor without an issue.
    renderDialog({
      restoreDraft: retryDraft({ agentId: "claude", prompt: PROMPT, includeIssue: false }),
    });
    await advanceTimersGradually(800);
    await submit();

    expect(mockSetIncludeIssueInFirstPrompt).not.toHaveBeenCalled();
  });

  it("doesn't send an issue still loading at Create", async () => {
    mockGetIssue.mockReturnValue(new Promise(() => {}));
    await openWithClaude();
    await toggleInclude();

    await submit();
    expect(launchedPrompt()).toBe(PROMPT);
  });
});

describe("NewWorktreeDialog — a new cloud machine (#17359)", () => {
  const MACHINE = { accountId: "ca_0123456789", machineType: "small", lifetimeHours: 2 };

  beforeEach(() => {
    vi.useFakeTimers();
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? {
            ok: true,
            result: { worktreeId: "/test/root-worktrees/feature/test", branch: "feature/test" },
          }
        : { ok: true, result: undefined }
    );
    mockGetCurrentUser.mockResolvedValue(null);
  });

  afterEach(() => {
    placement.onCloudChange = null;
    placement.onCommitChange = null;
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function nameBranch() {
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
  }

  async function chooseNewMachine(overrides: Record<string, unknown> = {}) {
    await act(async () => {
      placement.onCloudChange?.({
        accountId: MACHINE.accountId,
        label: "New machine · Personal",
        homeName: "This Mac",
        blocked: null,
        machine: () => MACHINE,
        ...overrides,
      });
    });
  }

  async function submit() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  const actionCalls = (actionId: string) =>
    mockDispatch.mock.calls.filter(([id]) => id === actionId);

  it("creates the worktree here, starting nothing for it, then asks for its machine", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await chooseNewMachine();

    expect(screen.getByTestId("create-worktree-button").textContent).toContain(
      "Create on new machine"
    );
    expect(screen.getByTestId("new-machine-setup-note").textContent).toContain(
      "off for a new machine. Your"
    );
    // The path stays this machine's: the worktree is made here first.
    expect(screen.getByTestId("worktree-path-input")).toBeTruthy();

    await submit();
    const created = actionCalls("worktree.create");
    expect(created).toHaveLength(1);
    expect((created[0]![1] as { options: Record<string, unknown> }).options).toMatchObject({
      newBranch: "feature/test",
      path: "/test/root-worktrees/feature/test",
      worktreeMode: "local",
    });
    expect(
      (created[0]![1] as { options: Record<string, unknown> }).options.provisionResource
    ).toBeUndefined();
    expect(actionCalls("agent.launch")).toHaveLength(0);
    expect(startCloudWorktreePlacement).toHaveBeenCalledWith({
      projectId: "test-project",
      worktreeId: "/test/root-worktrees/feature/test",
      branch: "feature/test",
      machine: MACHINE,
    });
  });

  it("holds Create while the machine can't be asked for, saying why", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await chooseNewMachine({ blocked: "Reading the machine sizes…", machine: () => null });

    const primary = screen.getByTestId("create-worktree-button");
    expect(primary.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Reading the machine sizes…")).toBeTruthy();
    await submit();
    expect(actionCalls("worktree.create")).toHaveLength(0);
    expect(startCloudWorktreePlacement).not.toHaveBeenCalled();
  });

  it("asks for no machine when the worktree couldn't be created here", async () => {
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: false, error: { message: "fatal: branch exists" } }
        : { ok: true, result: undefined }
    );
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await chooseNewMachine();
    await submit();
    expect(actionCalls("worktree.create")).toHaveLength(1);
    expect(startCloudWorktreePlacement).not.toHaveBeenCalled();
  });
});

describe("NewWorktreeDialog — open on its environment's machine (#17358)", () => {
  const RUN_HERE = { id: "r-here", name: "Dev server", terminals: [{ type: "terminal" }] };

  beforeEach(() => {
    vi.useFakeTimers();
    machineHandoff.offered = true;
    machineHandoff.open.mockResolvedValue({ status: "placing", hostId: "dt-box" });
    mockListBranches.mockResolvedValue(TEST_BRANCHES);
    mockGetRecentBranches.mockResolvedValue([]);
    mockGetAvailableBranch.mockImplementation((_root: string, name: string) =>
      Promise.resolve(name)
    );
    mockGetDefaultPath.mockImplementation((_root: string, branch: string) =>
      Promise.resolve(`/test/root-worktrees/${branch}`)
    );
    mockGetCurrentUser.mockResolvedValue(null);
    mockDispatch.mockImplementation(async (actionId: string) => {
      switch (actionId) {
        case "worktree.create":
          return { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test" } };
        case "worktree.waitUntilReady":
          return {
            ok: true,
            result: { setupState: "ready", stage: null, error: null, timedOut: false },
          };
        case "agent.launch":
          return { ok: true, result: { launched: true, terminalId: "t-1" } };
        default:
          return { ok: true, result: undefined };
      }
    });
    projectSettingsFixture.value = { resourceEnvironments: { cloud: {}, staging: {} } };
  });

  afterEach(() => {
    machineHandoff.offered = false;
    projectSettingsFixture.hostEnvironments = undefined;
    projectSettingsFixture.environmentsLoaded = true;
    recipeFixtures.recipes = [];
    firstAgentFixtures.lastAgentByProject = {};
    recipePickerCalls.selected = null;
    projectSettingsFixture.value = null;
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  async function nameBranch() {
    await act(async () => {
      fireEvent.change(screen.getByTestId("branch-name-input"), {
        target: { value: "feature/test" },
      });
    });
    await advanceTimersGradually(500);
  }

  async function pickEnvironment(name: string) {
    const group = screen.getByRole("radiogroup", { name: "Environment" });
    await act(async () => {
      fireEvent.click(within(group).getByRole("radio", { name }));
    });
  }

  async function chooseOpenOnMachine() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("open-on-machine"));
    });
  }

  async function submit() {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-worktree-button"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  function actionCalls(actionId: string) {
    return mockDispatch.mock.calls.filter(([id]) => id === actionId);
  }

  it("offers it for an environment, never for Local", async () => {
    renderDialog();
    await advanceTimersGradually(500);

    expect(screen.queryByTestId("open-on-machine")).toBeNull();
    await pickEnvironment("cloud");

    const toggle = screen.getByTestId("open-on-machine");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId("open-on-machine-detail")).toBeNull();
  });

  it("isn't offered where this window can't open a machine as a host", async () => {
    machineHandoff.offered = false;
    renderDialog();
    await advanceTimersGradually(500);
    await pickEnvironment("cloud");

    expect(screen.queryByTestId("open-on-machine")).toBeNull();
  });

  it("isn't offered, and does nothing, while another host is chosen", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();

    const placedSubmit = vi.fn();
    await act(async () => {
      placement.onCommitChange?.({
        hostId: "studio-02",
        hostName: "studio-02",
        homeName: "This Mac",
        status: "idle",
        unavailable: null,
        relativePath: null,
        submit: placedSubmit,
      });
    });

    expect(screen.queryByTestId("open-on-machine")).toBeNull();
    await submit();
    expect(placedSubmit).toHaveBeenCalledTimes(1);
    expect(actionCalls("worktree.create")).toHaveLength(0);
    expect(machineHandoff.open).not.toHaveBeenCalled();
  });

  it("isn't offered, and does nothing, while a new cloud machine is chosen", async () => {
    const machine = { accountId: "ca_0123456789", machineType: "small", lifetimeHours: 2 };
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();

    await act(async () => {
      placement.onCloudChange?.({
        accountId: machine.accountId,
        label: "New machine · Personal",
        homeName: "This Mac",
        blocked: null,
        machine: () => machine,
      });
    });

    expect(screen.queryByTestId("open-on-machine")).toBeNull();
    await submit();
    expect(actionCalls("worktree.create")[0]?.[1]).toMatchObject({
      options: { worktreeMode: "local" },
    });
    expect(machineHandoff.open).not.toHaveBeenCalled();
    expect(startCloudWorktreePlacement).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: "new-wt-id", machine })
    );
    expect(mockAddPendingCreation.mock.calls.at(-1)?.[1]).not.toHaveProperty("openOnMachine");
    placement.onCloudChange = null;
  });

  it("lists a settings file's environments when Project settings has none, and offers it there", async () => {
    projectSettingsFixture.value = {};
    projectSettingsFixture.hostEnvironments = { cloud: {} };
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();
    await submit();

    expect(actionCalls("worktree.create")[0]?.[1]).toMatchObject({
      options: { provisionResource: true, worktreeMode: "cloud" },
    });
    expect(machineHandoff.open).toHaveBeenCalledWith(
      expect.objectContaining({ environment: "cloud" })
    );
  });

  it("names what Create will do and turns the agent and recipe off here", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    renderDialog();
    await advanceTimersGradually(500);
    await pickEnvironment("cloud");
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-disabled")).toBeNull();
    expect((screen.getByTestId("first-agent-prompt") as HTMLTextAreaElement).disabled).toBe(false);

    await chooseOpenOnMachine();

    const toggle = screen.getByRole("checkbox", { name: "Open on its machine" });
    const detail = document.getElementById(toggle.getAttribute("aria-describedby") ?? "");
    expect(detail?.textContent).toContain("Once cloud's status names its ssh machine");
    expect(detail?.textContent).toContain("it's added for this worktree and removed with it");
    expect(detail?.textContent).toContain("Host setup opens to install and start it first");
    expect(screen.getByTestId("first-agent-picker").getAttribute("data-disabled")).toBe("true");
    expect(document.getElementById("recipe-selector-trigger")?.hasAttribute("disabled")).toBe(true);
    expect((screen.getByTestId("first-agent-prompt") as HTMLTextAreaElement).disabled).toBe(true);
  });

  it("provisions here, then hands the created worktree to its machine, starting nothing locally", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    recipePickerCalls.selected = RUN_HERE;
    const runRecipe = vi.mocked(useRecipeStore((s) => s.runRecipeWithResults));
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();
    await submit();

    expect(actionCalls("worktree.create")[0]?.[1]).toMatchObject({
      options: { provisionResource: true, worktreeMode: "cloud" },
    });
    expect(machineHandoff.open).toHaveBeenCalledTimes(1);
    expect(machineHandoff.open).toHaveBeenCalledWith({
      worktreeId: "new-wt-id",
      projectId: "test-project",
      environment: "cloud",
      label: "feature/test",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(actionCalls("agent.launch")).toHaveLength(0);
    expect(actionCalls("worktree.waitUntilReady")).toHaveLength(0);
    expect(runRecipe).not.toHaveBeenCalled();
    expect(mockAddPendingCreation).toHaveBeenCalledWith(
      "/test/root-worktrees/feature/test",
      expect.objectContaining({ worktreeMode: "cloud", openOnMachine: true })
    );
  });

  it("creates as before when it isn't chosen, starting the agent here", async () => {
    firstAgentFixtures.lastAgentByProject = { "test-project": "claude" };
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await submit();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(actionCalls("worktree.create")).toHaveLength(1);
    expect(machineHandoff.open).not.toHaveBeenCalled();
    expect(actionCalls("agent.launch")).toHaveLength(1);
    expect(mockAddPendingCreation.mock.calls.at(-1)?.[1]).not.toHaveProperty("openOnMachine");
  });

  it("never remembers an agent or recipe that was off because the worktree left", async () => {
    recipeFixtures.recipes = [{ id: "global-work", name: "Work", terminals: [] }];
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await act(async () => {
      fireEvent.click(screen.getByTestId("pick-agent-claude"));
    });
    await act(async () => {
      fireEvent.click(document.getElementById("recipe-selector-option-2")!);
    });
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();
    await submit();

    expect(machineHandoff.open).toHaveBeenCalledTimes(1);
    expect(mockSetLastAgent).not.toHaveBeenCalled();
    expect(mockSetLastRecipe).not.toHaveBeenCalled();
  });

  it("names the branch the host made, not the one asked for", async () => {
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: true, result: { worktreeId: "new-wt-id", branch: "feature/test-2" } }
        : { ok: true, result: undefined }
    );
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();
    await submit();

    expect(machineHandoff.open).toHaveBeenCalledWith(
      expect.objectContaining({ label: "feature/test-2" })
    );
  });

  it("starts no handoff when the create fails", async () => {
    mockDispatch.mockImplementation(async (actionId: string) =>
      actionId === "worktree.create"
        ? { ok: false, error: { message: "Branch already exists" } }
        : { ok: true, result: undefined }
    );
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();
    await submit();

    expect(actionCalls("worktree.create")).toHaveLength(1);
    expect(machineHandoff.open).not.toHaveBeenCalled();
  });

  it("asks again after a switch to another environment", async () => {
    renderDialog();
    await advanceTimersGradually(500);
    await nameBranch();
    await pickEnvironment("cloud");
    await chooseOpenOnMachine();
    expect(screen.getByTestId("open-on-machine").getAttribute("aria-checked")).toBe("true");

    await pickEnvironment("staging");

    expect(screen.getByTestId("open-on-machine").getAttribute("aria-checked")).toBe("false");
    await submit();
    expect(machineHandoff.open).not.toHaveBeenCalled();
  });

  it("keeps the choice through a Retry", async () => {
    renderDialog({
      restoreDraft: retryDraft({
        baseBranch: "main",
        branchMode: "new",
        worktreeMode: "cloud",
        openOnMachine: true,
      }),
    });
    await advanceTimersGradually(800);

    expect(screen.getByTestId("open-on-machine").getAttribute("aria-checked")).toBe("true");
    await submit();
    expect(machineHandoff.open).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: "new-wt-id", environment: "cloud" })
    );
  });

  it("holds a Retry that was to open on its machine until the environments have loaded", async () => {
    projectSettingsFixture.environmentsLoaded = false;
    projectSettingsFixture.value = null;
    const draft = retryDraft({
      baseBranch: "main",
      branchMode: "new",
      worktreeMode: "cloud",
      agentId: "claude",
      openOnMachine: true,
    });
    const onClose = vi.fn();
    const view = renderDialog({ restoreDraft: draft, onClose });
    await advanceTimersGradually(800);

    await submit();
    expect(actionCalls("worktree.create")).toHaveLength(0);
    expect(screen.getByText("Loading environments…")).toBeDefined();

    projectSettingsFixture.value = { resourceEnvironments: { cloud: {}, staging: {} } };
    projectSettingsFixture.environmentsLoaded = true;
    view.rerender(
      <NewWorktreeDialog
        isOpen={true}
        onClose={onClose}
        rootPath="/test/root"
        restoreDraft={draft}
      />
    );
    await advanceTimersGradually(100);
    await submit();

    expect(machineHandoff.open).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(actionCalls("agent.launch")).toHaveLength(0);
  });

  it("drops the choice on a Retry whose environment is no longer listed", async () => {
    renderDialog({
      restoreDraft: retryDraft({
        baseBranch: "main",
        branchMode: "new",
        worktreeMode: "gone-env",
        openOnMachine: true,
      }),
    });
    await advanceTimersGradually(800);

    expect(screen.queryByTestId("open-on-machine")).toBeNull();
    await submit();
    expect(machineHandoff.open).not.toHaveBeenCalled();
  });
});
