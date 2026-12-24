import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalRefreshTier } from "@shared/types/panel";
import type { FleetScopeToken } from "@shared/types/worktree";
import type { Issue, PR } from "@shared/types/forge";

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    number: 123,
    title: "Issue title",
    body: "",
    state: "open",
    rawState: "OPEN",
    url: "https://github.com/org/repo/issues/123",
    author: { login: "tester", avatarUrl: "", rawData: null },
    assignees: [],
    labels: [],
    commentCount: 0,
    createdAt: 0,
    updatedAt: 0,
    rawData: null,
    ...overrides,
  };
}

function makePR(overrides: Partial<PR> = {}): PR {
  return {
    number: 99,
    title: "PR title",
    body: "",
    state: "open",
    rawState: "OPEN",
    isDraft: false,
    merged: false,
    url: "https://github.com/org/repo/pull/99",
    author: { login: "alice", avatarUrl: "", rawData: null },
    baseRef: "main",
    headRef: "feature/pr-branch",
    createdAt: 0,
    updatedAt: 0,
    rawData: null,
    ...overrides,
  };
}

const {
  appSetStateMock,
  applyRendererPolicyMock,
  wakeMock,
  recordMruMock,
  setFocusedMock,
  logErrorWithContextMock,
  focusStateGetterMock,
  clearSidebarGestureMock,
  subscribeMock,
  panelSetStateMock,
  replaceWorktreeRevealObligationsMock,
  clearWorktreeRevealObligationsMock,
} = vi.hoisted(() => ({
  appSetStateMock: vi.fn().mockResolvedValue(undefined),
  applyRendererPolicyMock: vi.fn(),
  // Typed so a bare `vi.fn()` can't silently reintroduce the `undefined` return
  // that the policy's strict `=== false` obligation check exists to reject.
  wakeMock: vi.fn<(id: string) => boolean>(),
  replaceWorktreeRevealObligationsMock: vi.fn<(generation: number, ids: string[]) => void>(),
  clearWorktreeRevealObligationsMock: vi.fn<() => void>(),
  recordMruMock: vi.fn(),
  setFocusedMock: vi.fn(),
  logErrorWithContextMock: vi.fn(),
  focusStateGetterMock: vi.fn(() => ({
    isFocusMode: false,
    gestureSidebarHidden: false,
    gestureAssistantHidden: false,
    clearSidebarGesture: () => {},
  })),
  clearSidebarGestureMock: vi.fn(),
  subscribeMock: vi.fn(() => vi.fn()),
  panelSetStateMock: vi.fn(),
}));

type MockTerminal = {
  id: string;
  kind?: "terminal" | "browser" | "dev-preview" | "notes";
  worktreeId?: string;
  location?: "grid" | "dock" | "trash" | "background" | "overlay" | "dialog";
  hasPty?: boolean;
};
type MockTabGroup = {
  id: string;
  location: "grid" | "dock";
  worktreeId?: string;
  activeTabId: string;
  panelIds: string[];
};
type MockMaximizeTarget = { type: "panel" | "group"; id: string } | null;
type MockPreMaximizeLayout = {
  gridCols: number;
  gridItemCount: number;
  worktreeId: string | undefined;
} | null;
const terminalStoreState = {
  panelsById: {} as Record<string, MockTerminal>,
  panelIdsByWorktreeId: {} as Record<string, string[]>,
  panelIds: [] as string[],
  tabGroups: new Map<string, MockTabGroup>(),
  activeDockTerminalId: null as string | null,
  focusedId: null as string | null,
  mruList: [] as string[],
  maximizedId: null as string | null,
  maximizeTarget: null as MockMaximizeTarget,
  preMaximizeLayout: null as MockPreMaximizeLayout,
  recordMru: recordMruMock,
  setFocused: setFocusedMock,
};
panelSetStateMock.mockImplementation((patch: Record<string, unknown>) => {
  Object.assign(terminalStoreState, patch);
});
function setMockTerminals(terminals: MockTerminal[]) {
  terminalStoreState.panelsById = Object.fromEntries(terminals.map((t) => [t.id, t]));
  terminalStoreState.panelIds = terminals.map((t) => t.id);
}

vi.mock("@/clients", () => ({
  appClient: {
    setState: appSetStateMock,
  },
  projectClient: {
    setTerminals: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    applyRendererPolicy: applyRendererPolicyMock,
    wake: wakeMock,
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("@/services/terminal/worktreeRevealCoordinator", () => ({
  replaceWorktreeRevealObligations: replaceWorktreeRevealObligationsMock,
  clearWorktreeRevealObligations: clearWorktreeRevealObligationsMock,
}));

vi.mock("@/utils/errorContext", () => ({
  logErrorWithContext: logErrorWithContextMock,
}));

vi.mock("@/store/focusStore", () => ({
  useFocusStore: {
    getState: focusStateGetterMock,
  },
}));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: {
    getState: vi.fn(() => terminalStoreState),
    setState: panelSetStateMock,
    subscribe: subscribeMock,
  },
}));

import {
  createDeletedWorktreeRecord,
  getDeletedWorktreeTerminalIds,
  getPinnedDeletedWorktreeAnchorId,
  persistMruList,
  recordSidebarWorktreeOrder,
  useWorktreeSelectionStore,
  type DeletedWorktree,
} from "../worktreeStore";
import {
  _resetHostOwnedWritesForTesting,
  setHostOwnedWriteFlushBarrier,
} from "../persistence/hostOwnedWrites";
import {
  _resetTerminalInputGateForTesting,
  setHostInputBlock,
  setLeaseInputBlock,
} from "@/services/terminal/inputGate";
import {
  setCurrentProjectAwaitingCloneAccessor,
  setFleetArmedIdsAccessor,
  setFleetLastArmedIdAccessor,
} from "../storeAccessors";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";
import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import { getRecentViewSwitch, resetSwitchTraceForTesting } from "@/utils/switchTrace";

let armedIdsForFleet = new Set<string>();
setFleetArmedIdsAccessor(() => armedIdsForFleet);
let lastArmedIdForFleet: string | null = null;
setFleetLastArmedIdAccessor(() => lastArmedIdForFleet);

// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock for the synchronous peek() call sites.
beforeAll(async () => {
  await loadTerminalService();
});

describe("worktreeStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default to a wake that actually painted (an already-mounted terminal), so
    // only tests that opt in exercise the reveal-obligation path. clearAllMocks
    // drops calls but keeps implementations, hence the reinstall here.
    wakeMock.mockReturnValue(true);
    useWorktreeSelectionStore.getState().reset();
    terminalStoreState.panelsById = {};
    terminalStoreState.panelIds = [];
    terminalStoreState.tabGroups = new Map();
    terminalStoreState.activeDockTerminalId = null;
    terminalStoreState.focusedId = null;
    terminalStoreState.mruList = [];
    terminalStoreState.maximizedId = null;
    terminalStoreState.maximizeTarget = null;
    terminalStoreState.preMaximizeLayout = null;
    // clearAllMocks() wipes the panelSetStateMock implementation too, so
    // reinstall it on every test — otherwise panelSetStateMock becomes a
    // noop and the maximize-clear assertions silently miss behavior drift.
    panelSetStateMock.mockImplementation((patch: Record<string, unknown>) => {
      Object.assign(terminalStoreState, patch);
    });
    focusStateGetterMock.mockReturnValue({
      isFocusMode: false,
      gestureSidebarHidden: false,
      gestureAssistantHidden: false,
      clearSidebarGesture: clearSidebarGestureMock,
    });
    clearSidebarGestureMock.mockReset();
  });

  describe("a sidebar hidden by choice, when a dialog opens", () => {
    const openers: Array<[string, () => void]> = [
      ["openCreateDialog", () => useWorktreeSelectionStore.getState().openCreateDialog()],
      [
        "openCreateDialogForPR",
        () => useWorktreeSelectionStore.getState().openCreateDialogForPR(makePR()),
      ],
      [
        "openBulkCreateDialog",
        () => useWorktreeSelectionStore.getState().openBulkCreateDialog([makeIssue()]),
      ],
      [
        "openBulkCreateDialogForPRs",
        () => useWorktreeSelectionStore.getState().openBulkCreateDialogForPRs([makePR()]),
      ],
      ["openQuickCreate", () => useWorktreeSelectionStore.getState().openQuickCreate()],
    ];

    beforeEach(() => {
      focusStateGetterMock.mockReturnValue({
        isFocusMode: true,
        gestureSidebarHidden: true,
        gestureAssistantHidden: false,
        clearSidebarGesture: clearSidebarGestureMock,
      });
    });

    afterEach(() => setCurrentProjectAwaitingCloneAccessor(() => false));

    it.each(openers)("%s brings it back", (_name, open) => {
      open();
      expect(clearSidebarGestureMock).toHaveBeenCalledTimes(1);
    });

    it.each(openers)("%s leaves it hidden while the clone is pending (#18532)", (_name, open) => {
      setCurrentProjectAwaitingCloneAccessor(() => true);
      open();
      expect(clearSidebarGestureMock).not.toHaveBeenCalled();
    });
  });

  it("openCreateDialog does not throw when window is unavailable", () => {
    const originalWindow = (globalThis as { window?: Window }).window;
    // @ts-expect-error - test intentionally removes browser global
    delete globalThis.window;

    focusStateGetterMock.mockReturnValue({
      isFocusMode: true,
      gestureSidebarHidden: true,
      gestureAssistantHidden: false,
      clearSidebarGesture: clearSidebarGestureMock,
    });

    expect(() =>
      useWorktreeSelectionStore.getState().openCreateDialog(makeIssue({ title: "x" }))
    ).not.toThrow();

    if (originalWindow) {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("openCreateDialogForPR opens dialog with PR context and clears issue context", () => {
    const pr = makePR();

    useWorktreeSelectionStore.getState().openCreateDialogForPR(pr);

    const { createDialog } = useWorktreeSelectionStore.getState();
    expect(createDialog.isOpen).toBe(true);
    expect(createDialog.initialPR).toEqual(pr);
    expect(createDialog.initialIssue).toBeNull();
  });

  it("openCreateDialog clears PR context when opening for an issue", () => {
    const pr = makePR();
    useWorktreeSelectionStore.getState().openCreateDialogForPR(pr);

    const issue = makeIssue();
    useWorktreeSelectionStore.getState().openCreateDialog(issue);

    const { createDialog } = useWorktreeSelectionStore.getState();
    expect(createDialog.initialIssue).toEqual(issue);
    expect(createDialog.initialPR).toBeNull();
  });

  it("closeCreateDialog clears both issue and PR context", () => {
    const pr = makePR();
    useWorktreeSelectionStore.getState().openCreateDialogForPR(pr);
    useWorktreeSelectionStore.getState().closeCreateDialog();

    const { createDialog } = useWorktreeSelectionStore.getState();
    expect(createDialog.isOpen).toBe(false);
    expect(createDialog.initialPR).toBeNull();
    expect(createDialog.initialIssue).toBeNull();
  });

  it("stores onCreated callback when opening dialog", () => {
    const callback = vi.fn();
    useWorktreeSelectionStore.getState().openCreateDialog(null, { onCreated: callback });

    const state = useWorktreeSelectionStore.getState();
    expect(state.createDialog.isOpen).toBe(true);
    expect(state.createDialog.onCreated).toBe(callback);
  });

  it("clears onCreated callback when closing dialog", () => {
    const callback = vi.fn();
    useWorktreeSelectionStore.getState().openCreateDialog(null, { onCreated: callback });
    useWorktreeSelectionStore.getState().closeCreateDialog();

    expect(useWorktreeSelectionStore.getState().createDialog.onCreated).toBeUndefined();
  });

  it("openBulkCreateDialog stores onComplete callback", () => {
    const onComplete = vi.fn();
    const issue = makeIssue({ number: 1, title: "issue" });
    useWorktreeSelectionStore.getState().openBulkCreateDialog([issue], onComplete);

    const { bulkCreateDialog } = useWorktreeSelectionStore.getState();
    expect(bulkCreateDialog.isOpen).toBe(true);
    expect(bulkCreateDialog.mode).toBe("issue");
    expect(bulkCreateDialog.onComplete).toBe(onComplete);
  });

  it("openBulkCreateDialogForPRs stores onComplete callback", () => {
    const onComplete = vi.fn();
    const pr = makePR({ number: 1, title: "pr", headRef: "feature/pr" });
    useWorktreeSelectionStore.getState().openBulkCreateDialogForPRs([pr], onComplete);

    const { bulkCreateDialog } = useWorktreeSelectionStore.getState();
    expect(bulkCreateDialog.isOpen).toBe(true);
    expect(bulkCreateDialog.mode).toBe("pr");
    expect(bulkCreateDialog.onComplete).toBe(onComplete);
  });

  it("closeBulkCreateDialog clears stored onComplete to prevent stale retention", () => {
    const onComplete = vi.fn();
    useWorktreeSelectionStore.getState().openBulkCreateDialog([], onComplete);
    useWorktreeSelectionStore.getState().closeBulkCreateDialog();

    const { bulkCreateDialog } = useWorktreeSelectionStore.getState();
    expect(bulkCreateDialog.isOpen).toBe(false);
    expect(bulkCreateDialog.onComplete).toBeUndefined();
  });

  it("openCreateDialogForPR does not throw when window is unavailable", () => {
    const originalWindow = (globalThis as { window?: Window }).window;
    // @ts-expect-error - test intentionally removes browser global
    delete globalThis.window;

    focusStateGetterMock.mockReturnValue({
      isFocusMode: true,
      gestureSidebarHidden: true,
      gestureAssistantHidden: false,
      clearSidebarGesture: clearSidebarGestureMock,
    });

    expect(() =>
      useWorktreeSelectionStore
        .getState()
        .openCreateDialogForPR(makePR({ number: 5, title: "fork pr" }))
    ).not.toThrow();

    if (originalWindow) {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("clears stale pending worktree selection without reapplying renderer policy", () => {
    useWorktreeSelectionStore.setState({
      activeWorktreeId: "wt-b",
      pendingWorktreeId: "wt-a",
      _policyGeneration: 4,
    });

    useWorktreeSelectionStore.getState().applyPendingWorktreeSelection("wt-a");

    expect(useWorktreeSelectionStore.getState().pendingWorktreeId).toBeNull();
    expect(applyRendererPolicyMock).not.toHaveBeenCalled();
  });

  it("applies pending worktree selection only for the still-active worktree", () => {
    setMockTerminals([
      { id: "term-a", worktreeId: "wt-a", location: "grid" },
      { id: "term-b", worktreeId: "wt-b", location: "grid" },
      { id: "dock-global", location: "dock" },
    ]);
    useWorktreeSelectionStore.setState({
      activeWorktreeId: "wt-a",
      pendingWorktreeId: "wt-a",
      _policyGeneration: 7,
    });

    useWorktreeSelectionStore.getState().applyPendingWorktreeSelection("wt-a");

    expect(applyRendererPolicyMock).toHaveBeenCalledTimes(3);
    expect(useWorktreeSelectionStore.getState().pendingWorktreeId).toBeNull();
    expect(applyRendererPolicyMock.mock.calls).toEqual([
      ["term-a", TerminalRefreshTier.VISIBLE],
      ["term-b", TerminalRefreshTier.BACKGROUND],
      ["dock-global", TerminalRefreshTier.BACKGROUND],
    ]);
    expect(wakeMock).toHaveBeenCalledTimes(1);
    expect(wakeMock).toHaveBeenCalledWith("term-a");
  });

  it("records a switch only when the person is shown another worktree's panes", () => {
    resetSwitchTraceForTesting();
    try {
      // Hydration from no worktree shows nothing that was on screen before.
      useWorktreeSelectionStore.getState().setActiveWorktree("wt-a");
      expect(getRecentViewSwitch(10_000)).toBeNull();

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");
      expect(getRecentViewSwitch(10_000)?.kind).toBe("worktree");

      resetSwitchTraceForTesting();
      useWorktreeSelectionStore.getState().setActiveWorktree("wt-a");
      expect(getRecentViewSwitch(10_000)?.kind).toBe("worktree");

      // A fleet scope keeps its grid across selections.
      resetSwitchTraceForTesting();
      useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.getState().selectWorktree("wt-a");
      useWorktreeSelectionStore.getState().setActiveWorktree("wt-b");
      expect(getRecentViewSwitch(10_000)).toBeNull();
    } finally {
      resetSwitchTraceForTesting();
    }
  });

  it("applies renderer policy synchronously per selection, leaving the latest winner correct", async () => {
    setMockTerminals([
      { id: "term-a", worktreeId: "wt-a", location: "grid" },
      { id: "term-b", worktreeId: "wt-b", location: "grid" },
    ]);

    // Post-#8402 the policy runs in-tick, so back-to-back selections each
    // complete fully rather than the first being dropped by a stale-microtask
    // generation guard. The net result must still leave the latest winner
    // (wt-b) VISIBLE and the previous worktree BACKGROUND.
    useWorktreeSelectionStore.getState().selectWorktree("wt-a");
    useWorktreeSelectionStore.getState().selectWorktree("wt-b");

    expect(useWorktreeSelectionStore.getState().activeWorktreeId).toBe("wt-b");
    expect(applyRendererPolicyMock.mock.calls).toEqual([
      ["term-a", TerminalRefreshTier.VISIBLE],
      ["term-b", TerminalRefreshTier.BACKGROUND],
      ["term-a", TerminalRefreshTier.BACKGROUND],
      ["term-b", TerminalRefreshTier.VISIBLE],
    ]);
    // The final wake reflects the winning selection.
    expect(wakeMock.mock.calls).toEqual([["term-a"], ["term-b"]]);

    // Proof-by-drain: the old dynamic import left deferred work on the
    // microtask queue. Flushing must produce no additional policy/focus
    // calls — confirming nothing is queued post-#8402.
    const policyCallsBeforeDrain = applyRendererPolicyMock.mock.calls.length;
    const setFocusedCallsBeforeDrain = setFocusedMock.mock.calls.length;
    await Promise.resolve();
    await Promise.resolve();
    expect(applyRendererPolicyMock.mock.calls.length).toBe(policyCallsBeforeDrain);
    expect(setFocusedMock.mock.calls.length).toBe(setFocusedCallsBeforeDrain);
  });

  it("wakes active worktree PTY terminals even when policy tier is already visible", () => {
    setMockTerminals([
      { id: "agent-a", worktreeId: "wt-a", location: "grid", kind: "terminal" },
      { id: "plain-a", worktreeId: "wt-a", location: "grid", kind: "terminal" },
      { id: "browser-a", worktreeId: "wt-a", location: "grid", kind: "browser" },
      { id: "dead-a", worktreeId: "wt-a", location: "grid", kind: "terminal", hasPty: false },
      { id: "term-b", worktreeId: "wt-b", location: "grid", kind: "terminal" },
    ]);

    useWorktreeSelectionStore.getState().selectWorktree("wt-a");

    expect(applyRendererPolicyMock).toHaveBeenCalledTimes(5);

    expect(wakeMock.mock.calls).toEqual([["agent-a"], ["plain-a"]]);
  });

  describe("reveal obligations (#11640)", () => {
    it("arms an obligation for every wake that could not paint", () => {
      setMockTerminals([
        { id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" },
        { id: "term-b", worktreeId: "wt-a", location: "grid", kind: "terminal" },
      ]);
      // The switch runs before React re-renders, so both hosts are still parked
      // offscreen and neither wake can paint.
      wakeMock.mockReturnValue(false);

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      const generation = useWorktreeSelectionStore.getState()._policyGeneration;
      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledTimes(1);
      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(generation, [
        "term-a",
        "term-b",
      ]);
    });

    it("does not arm an obligation for a wake that painted", () => {
      setMockTerminals([{ id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" }]);
      wakeMock.mockReturnValue(true);

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(expect.any(Number), []);
    });

    it("treats only an explicit false as a failed wake", () => {
      setMockTerminals([{ id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" }]);
      // A bare `vi.fn()` service mock returns undefined. Arming on that would
      // start coordinator work across every suite that stubs the service.
      wakeMock.mockReturnValue(undefined as unknown as boolean);

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(expect.any(Number), []);
    });

    it("arms an obligation when the wake throws", () => {
      setMockTerminals([{ id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" }]);
      wakeMock.mockImplementation(() => {
        throw new Error("wake boom");
      });

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      expect(logErrorWithContextMock).toHaveBeenCalled();
      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(expect.any(Number), [
        "term-a",
      ]);
    });

    it("never arms non-grid surfaces, which have their own reveal owners", () => {
      setMockTerminals([
        { id: "grid-a", worktreeId: "wt-a", location: "grid", kind: "terminal" },
        // The Assistant is overlay-hosted and owned by its own reveal
        // coordinator; dock/trash manage their own visibility. None of them
        // route through TerminalPane's onAttached, so an obligation for one
        // could never be discharged.
        { id: "assistant", worktreeId: "wt-a", location: "overlay", kind: "terminal" },
        { id: "docked", worktreeId: "wt-a", location: "dock", kind: "terminal" },
        { id: "trashed", worktreeId: "wt-a", location: "trash", kind: "terminal" },
      ]);
      wakeMock.mockReturnValue(false);

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(expect.any(Number), [
        "grid-a",
      ]);
    });

    it("replaces the tracked set on every policy pass so stale generations drop", () => {
      setMockTerminals([
        { id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" },
        { id: "term-b", worktreeId: "wt-b", location: "grid", kind: "terminal" },
      ]);
      wakeMock.mockReturnValue(false);

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");
      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      // wt-a's obligation is not carried forward — the second pass replaces it.
      expect(replaceWorktreeRevealObligationsMock.mock.calls.map(([, ids]) => ids)).toEqual([
        ["term-a"],
        ["term-b"],
      ]);
    });

    it("does not touch obligations when the policy generation guard bails", () => {
      setMockTerminals([{ id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" }]);
      useWorktreeSelectionStore.setState({
        activeWorktreeId: "wt-b",
        pendingWorktreeId: "wt-a",
      });

      useWorktreeSelectionStore.getState().applyPendingWorktreeSelection("wt-a");

      expect(replaceWorktreeRevealObligationsMock).not.toHaveBeenCalled();
    });

    it("replays the CURRENT generation for a pending selection", () => {
      setMockTerminals([{ id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" }]);
      wakeMock.mockReturnValue(false);
      useWorktreeSelectionStore.setState({
        activeWorktreeId: "wt-a",
        pendingWorktreeId: "wt-a",
        _policyGeneration: 7,
      });

      useWorktreeSelectionStore.getState().applyPendingWorktreeSelection("wt-a");

      // Not a bump — the coordinator relies on this to carry a live obligation
      // across the replay rather than superseding it.
      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(7, ["term-a"]);
    });

    it("arms fleet-scope armed terminals from other worktrees", () => {
      setMockTerminals([
        { id: "term-a", worktreeId: "wt-a", location: "grid", kind: "terminal" },
        { id: "term-b", worktreeId: "wt-b", location: "grid", kind: "terminal" },
      ]);
      wakeMock.mockReturnValue(false);
      armedIdsForFleet = new Set(["term-b"]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-a" });

      useWorktreeSelectionStore.getState().enterFleetScope();

      // term-b mounts fresh into the fleet grid, so it needs the same treatment
      // as the active worktree's own panes.
      expect(replaceWorktreeRevealObligationsMock).toHaveBeenCalledWith(expect.any(Number), [
        "term-a",
        "term-b",
      ]);
      armedIdsForFleet = new Set<string>();
    });

    it("clears obligations on reset — the generation bump can't reach them", () => {
      const before = clearWorktreeRevealObligationsMock.mock.calls.length;

      useWorktreeSelectionStore.getState().reset();

      expect(clearWorktreeRevealObligationsMock.mock.calls.length).toBe(before + 1);
    });
  });

  it("setActiveWorktree syncs focusedWorktreeId to clear stale focus", () => {
    useWorktreeSelectionStore.setState({
      activeWorktreeId: "wt-a",
      focusedWorktreeId: "wt-b",
      expandedTerminals: new Set(["t1"]),
    });

    useWorktreeSelectionStore.getState().setActiveWorktree("wt-a");

    const state = useWorktreeSelectionStore.getState();
    expect(state.activeWorktreeId).toBe("wt-a");
    expect(state.focusedWorktreeId).toBe("wt-a");
    // Same-ID path preserves expandedTerminals
    expect(state.expandedTerminals.has("t1")).toBe(true);
  });

  describe("pendingCreations", () => {
    it("addPendingCreation seeds a creating entry keyed by path", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      const entry = useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path");
      expect(entry).toBeDefined();
      expect(entry?.branch).toBe("feature/foo");
      expect(entry?.status).toBe("creating");
      expect(entry?.startedAt).toBeGreaterThan(0);
    });

    it("addPendingCreation is idempotent for in-flight creations", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      const firstStartedAt = useWorktreeSelectionStore
        .getState()
        .pendingCreations.get("/abs/path")?.startedAt;
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/bar" });
      const entry = useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path");
      // First write wins for in-flight; branch and startedAt unchanged.
      expect(entry?.branch).toBe("feature/foo");
      expect(entry?.startedAt).toBe(firstStartedAt);
    });

    it("addPendingCreation replaces an error entry so retry resets status", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      useWorktreeSelectionStore.getState().failPendingCreation("/abs/path", "boom");
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      const entry = useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path");
      expect(entry?.status).toBe("creating");
      expect(entry?.error).toBeUndefined();
    });

    it("records the host's progress on the row still being created", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", { branch: "feature/foo" });
      store.addPendingCreation("/abs/other", { branch: "feature/bar" });
      const before = useWorktreeSelectionStore.getState().pendingCreations;
      store.updatePendingCreationProgress("/abs/path", {
        stage: "checkout",
        percent: 42,
      });
      const { pendingCreations } = useWorktreeSelectionStore.getState();
      expect(pendingCreations.get("/abs/path")?.progress).toEqual({
        stage: "checkout",
        percent: 42,
      });
      expect(pendingCreations.get("/abs/other")?.progress).toBeUndefined();
      // The sidebar subscribes to the map, so a new one is what redraws the row.
      expect(pendingCreations).not.toBe(before);
      expect(before.get("/abs/path")?.progress).toBeUndefined();
    });

    it("doesn't fall back to queued when another request for the path starts waiting", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", { branch: "feature/foo" });
      const progress = () =>
        useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path")?.progress;
      store.updatePendingCreationProgress("/abs/path", { stage: "queued" });
      expect(progress()).toEqual({ stage: "queued" });
      store.updatePendingCreationProgress("/abs/path", { stage: "checkout", percent: 42 });
      store.updatePendingCreationProgress("/abs/path", { stage: "queued" });
      expect(progress()).toEqual({ stage: "checkout", percent: 42 });
    });

    it("ignores progress for an unknown path or a creation that already failed", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", { branch: "feature/foo" });
      store.updatePendingCreationProgress("/abs/path", {
        stage: "checkout",
        percent: 42,
      });
      store.failPendingCreation("/abs/path", "boom");
      const before = useWorktreeSelectionStore.getState().pendingCreations;
      expect(before.get("/abs/path")?.progress).toBeUndefined();
      store.updatePendingCreationProgress("/abs/path", {
        stage: "checkout",
        percent: 43,
      });
      store.updatePendingCreationProgress("/abs/unknown", { stage: "queued" });
      expect(useWorktreeSelectionStore.getState().pendingCreations).toBe(before);
      expect(before.get("/abs/path")?.progress).toBeUndefined();
    });

    it("keeps the retry draft through a failure so Retry can restore it", () => {
      useWorktreeSelectionStore.getState().addPendingCreation("/abs/path", {
        branch: "feature/foo",
        recipeId: "recipe-1",
        agentId: "claude",
        prompt: "fix the login bug",
      });
      useWorktreeSelectionStore.getState().failPendingCreation("/abs/path", "boom");
      const entry = useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path");
      expect(entry?.status).toBe("error");
      expect(entry?.recipeId).toBe("recipe-1");
      expect(entry?.agentId).toBe("claude");
      expect(entry?.prompt).toBe("fix the login bug");
    });

    it("openCreateDialog carries a restore draft and closing clears it", () => {
      const restoreDraft = {
        path: "/abs/path",
        branch: "feature/foo",
        agentId: "claude",
        prompt: "fix the login bug",
      };
      useWorktreeSelectionStore.getState().openCreateDialog(null, { restoreDraft });
      let dialog = useWorktreeSelectionStore.getState().createDialog;
      expect(dialog.restoreDraft).toEqual(restoreDraft);
      useWorktreeSelectionStore.getState().closeCreateDialog();
      dialog = useWorktreeSelectionStore.getState().createDialog;
      expect(dialog.restoreDraft).toBeNull();
    });

    it("retryPendingCreation reopens the dialog with the whole failed request", () => {
      const issue = makeIssue({ number: 42 });
      const pr = makePR({ number: 7, headRef: "feature/pr-head" });
      const request = {
        branch: "feature/foo",
        issue,
        pr,
        baseBranch: "origin/release",
        branchMode: "existing" as const,
        fromRemote: true,
        worktreeMode: "docker",
        recipeId: null,
        agentId: "claude",
        prompt: "fix the login bug",
        includeIssue: true,
      };
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", request);
      store.failPendingCreation("/abs/path", "fatal: boom");
      store.addPendingCreation("/abs/other", { branch: "feature/other" });

      useWorktreeSelectionStore.getState().retryPendingCreation("/abs/path");

      const state = useWorktreeSelectionStore.getState();
      expect(state.pendingCreations.has("/abs/path")).toBe(false);
      expect(state.pendingCreations.has("/abs/other")).toBe(true);
      expect(state.createDialog.isOpen).toBe(true);
      expect(state.createDialog.initialIssue).toBe(issue);
      expect(state.createDialog.initialPR).toBe(pr);
      // Row bookkeeping stays behind: the dialog gets the request and nothing else.
      expect(state.createDialog.restoreDraft).toEqual({ path: "/abs/path", ...request });
    });

    it("retryPendingCreation leaves other rows and a closed dialog alone for an unknown path", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      useWorktreeSelectionStore.getState().retryPendingCreation("/unknown");
      const state = useWorktreeSelectionStore.getState();
      expect(state.createDialog.isOpen).toBe(false);
      expect(state.pendingCreations.has("/abs/path")).toBe(true);
    });

    // Straight from the Retry, with no close between, so the opening itself has
    // to drop the draft.
    it.each([
      ["an ordinary opening", () => useWorktreeSelectionStore.getState().openCreateDialog(null)],
      [
        "a PR opening",
        () => useWorktreeSelectionStore.getState().openCreateDialogForPR(makePR({ number: 3 })),
      ],
    ])("%s after a Retry starts without its draft", (_label, open) => {
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", {
        branch: "feature/foo",
        issue: makeIssue(),
        pr: makePR({ number: 7 }),
      });
      store.failPendingCreation("/abs/path", "boom");
      useWorktreeSelectionStore.getState().retryPendingCreation("/abs/path");
      expect(useWorktreeSelectionStore.getState().createDialog.restoreDraft).not.toBeNull();

      open();

      const dialog = useWorktreeSelectionStore.getState().createDialog;
      expect(dialog.restoreDraft).toBeNull();
      expect(dialog.initialIssue).toBeNull();
      expect(dialog.initialPR?.number).not.toBe(7);
    });

    it("resolvePendingCreation removes the entry", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      useWorktreeSelectionStore.getState().resolvePendingCreation("/abs/path");
      expect(useWorktreeSelectionStore.getState().pendingCreations.has("/abs/path")).toBe(false);
    });

    it("resolvePendingCreation keeps a failed entry until it is dismissed (#18571)", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", { branch: "feature/foo" });
      store.failPendingCreation("/abs/path", "Workspace Host crashed");
      store.resolvePendingCreation("/abs/path");
      expect(useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path")).toMatchObject({
        status: "error",
        error: "Workspace Host crashed",
      });

      store.dismissPendingCreation("/abs/path");
      expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(0);
    });

    it("resolvePendingCreation clears a row whose outcome was never learned (#18571)", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addPendingCreation("/abs/path", { branch: "feature/foo" });
      store.failPendingCreation("/abs/path", "Still running", { outcomeUnknown: true });
      expect(useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path")?.status).toBe(
        "error"
      );

      store.resolvePendingCreation("/abs/path");
      expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(0);
    });

    it("resolvePendingCreation is a no-op when no entry matches", () => {
      const before = useWorktreeSelectionStore.getState().pendingCreations;
      useWorktreeSelectionStore.getState().resolvePendingCreation("/unknown");
      // No state churn — same Map reference.
      expect(useWorktreeSelectionStore.getState().pendingCreations).toBe(before);
    });

    it("failPendingCreation flips status to error and records the message", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      useWorktreeSelectionStore.getState().failPendingCreation("/abs/path", "permission denied");
      const entry = useWorktreeSelectionStore.getState().pendingCreations.get("/abs/path");
      expect(entry?.status).toBe("error");
      expect(entry?.error).toBe("permission denied");
    });

    it("failPendingCreation on an unknown path is a no-op", () => {
      const before = useWorktreeSelectionStore.getState().pendingCreations;
      useWorktreeSelectionStore.getState().failPendingCreation("/unknown", "boom");
      expect(useWorktreeSelectionStore.getState().pendingCreations).toBe(before);
    });

    it("dismissPendingCreation removes the entry regardless of status", () => {
      useWorktreeSelectionStore
        .getState()
        .addPendingCreation("/abs/path", { branch: "feature/foo" });
      useWorktreeSelectionStore.getState().failPendingCreation("/abs/path", "boom");
      useWorktreeSelectionStore.getState().dismissPendingCreation("/abs/path");
      expect(useWorktreeSelectionStore.getState().pendingCreations.has("/abs/path")).toBe(false);
    });

    describe("on a Windows host", () => {
      beforeEach(() => {
        _resetHostPlatformForTests();
        setHostPlatformInfo({ platform: "win32" });
      });

      afterEach(() => {
        _resetHostPlatformForTests();
      });

      // The dialog keys the row by the typed path; the host reports the realpath.
      const typed = "c:/dev/app-worktrees/feature-x";
      const reported = "C:\\Dev\\app-worktrees\\feature-x";

      it("resolves the row when the host reports backslashes and different case", () => {
        const store = useWorktreeSelectionStore.getState();
        store.addPendingCreation(typed, { branch: "feature-x" });
        store.resolvePendingCreation("C:\\dev\\app-worktrees\\other");
        expect(useWorktreeSelectionStore.getState().pendingCreations.has(typed)).toBe(true);

        useWorktreeSelectionStore.getState().resolvePendingCreation(reported);
        expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(0);
      });

      it("fails and dismisses the row by either spelling", () => {
        const store = useWorktreeSelectionStore.getState();
        store.addPendingCreation(typed, { branch: "feature-x" });
        store.failPendingCreation(reported, "already exists");
        const entry = useWorktreeSelectionStore.getState().pendingCreations.get(typed);
        expect(entry?.status).toBe("error");
        expect(entry?.error).toBe("already exists");

        useWorktreeSelectionStore.getState().resolvePendingCreation(reported);
        expect(useWorktreeSelectionStore.getState().pendingCreations.has(typed)).toBe(true);

        useWorktreeSelectionStore.getState().dismissPendingCreation(reported);
        expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(0);
      });

      it("a retry spelled differently replaces the failed row instead of adding a second", () => {
        const store = useWorktreeSelectionStore.getState();
        store.addPendingCreation(typed, { branch: "feature-x" });
        store.failPendingCreation(typed, "boom");
        useWorktreeSelectionStore.getState().addPendingCreation(reported, { branch: "feature-x" });

        const { pendingCreations } = useWorktreeSelectionStore.getState();
        expect([...pendingCreations.keys()]).toEqual([reported]);
        expect(pendingCreations.get(reported)?.status).toBe("creating");
      });
    });

    it("matches only the exact spelling on a POSIX host", () => {
      _resetHostPlatformForTests();
      setHostPlatformInfo({ platform: "linux" });
      try {
        const store = useWorktreeSelectionStore.getState();
        store.addPendingCreation("/home/dev/App-worktrees/x", { branch: "x" });
        store.resolvePendingCreation("/home/dev/app-worktrees/x");
        expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(1);

        useWorktreeSelectionStore.getState().resolvePendingCreation("/home/dev/App-worktrees/x/");
        expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(1);

        useWorktreeSelectionStore.getState().resolvePendingCreation("/home/dev/App-worktrees/x");
        expect(useWorktreeSelectionStore.getState().pendingCreations.size).toBe(0);
      } finally {
        _resetHostPlatformForTests();
      }
    });
  });

  it("setActiveWorktree(null) clears both activeWorktreeId and focusedWorktreeId", () => {
    useWorktreeSelectionStore.setState({
      activeWorktreeId: "wt-a",
      focusedWorktreeId: "wt-a",
    });

    useWorktreeSelectionStore.getState().setActiveWorktree(null);

    const state = useWorktreeSelectionStore.getState();
    expect(state.activeWorktreeId).toBeNull();
    expect(state.focusedWorktreeId).toBeNull();
  });

  it("restores each worktree's own tracked terminal and does not re-focus the previous one", () => {
    setMockTerminals([
      { id: "term-a", worktreeId: "wt-a", location: "grid" },
      { id: "term-b", worktreeId: "wt-b", location: "grid" },
    ]);
    useWorktreeSelectionStore.getState().trackTerminalFocus("wt-a", "term-a");
    useWorktreeSelectionStore.getState().trackTerminalFocus("wt-b", "term-b");

    // Post-#8402 focus restore runs in-tick: selecting wt-a focuses its own
    // tracked terminal immediately.
    useWorktreeSelectionStore.getState().selectWorktree("wt-a");
    expect(setFocusedMock).toHaveBeenCalledWith("term-a");

    setFocusedMock.mockClear();

    // Switching to wt-b must restore wt-b's terminal, never re-focus wt-a's.
    useWorktreeSelectionStore.getState().selectWorktree("wt-b");
    expect(setFocusedMock).toHaveBeenCalledWith("term-b");
    expect(setFocusedMock).not.toHaveBeenCalledWith("term-a");
  });

  describe("durable restore selection (#9512)", () => {
    it("selectWorktree (default user source) records the durable restore target", () => {
      useWorktreeSelectionStore.getState().selectWorktree("wt-user-pick");

      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBe("wt-user-pick");
      expect(state.restoreWorktreeId).toBe("wt-user-pick");
    });

    it("selectWorktree with source 'focus' updates active but NOT the restore target", async () => {
      // Seed a deliberate selection first.
      useWorktreeSelectionStore.getState().selectWorktree("wt-root");
      recordMruMock.mockClear();
      appSetStateMock.mockClear();

      // A terminal in a temp worktree gains focus → incidental promotion.
      useWorktreeSelectionStore.getState().selectWorktree("wt-temp-pr", { source: "focus" });
      // persistActiveWorktree defers its setState through a dynamic import; drain.
      await Promise.resolve();
      await Promise.resolve();

      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBe("wt-temp-pr");
      // The durable selection stays on root, so the project round-trips to root.
      expect(state.restoreWorktreeId).toBe("wt-root");
      // Incidental promotion must not pollute the worktree MRU…
      expect(recordMruMock).not.toHaveBeenCalledWith("worktree:wt-temp-pr");
      // …nor persist the temp worktree to the main-process store.
      expect(appSetStateMock).not.toHaveBeenCalledWith({ activeWorktreeId: "wt-temp-pr" });
    });

    it("setActiveWorktree records the durable restore target for a concrete id", () => {
      useWorktreeSelectionStore.getState().setActiveWorktree("wt-card-click");

      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBe("wt-card-click");
      expect(state.restoreWorktreeId).toBe("wt-card-click");
    });

    it("setActiveWorktree(null) clears the restore target when the cleared worktree WAS durable", () => {
      // The active worktree is also the durable selection (a feature worktree
      // the user deliberately selected), then it gets removed.
      useWorktreeSelectionStore.getState().setActiveWorktree("wt-feature");
      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBe("wt-feature");

      useWorktreeSelectionStore.getState().setActiveWorktree(null);

      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBeNull();
      expect(state.restoreWorktreeId).toBeNull();
    });

    it("setActiveWorktree(null) preserves the restore target when a focus-promoted worktree is cleared", () => {
      // Durable selection = root; a temp worktree is only incidentally active.
      useWorktreeSelectionStore.getState().selectWorktree("wt-root");
      useWorktreeSelectionStore.getState().selectWorktree("wt-temp-pr", { source: "focus" });
      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBe("wt-root");

      // The temp worktree is torn down → active cleared.
      useWorktreeSelectionStore.getState().setActiveWorktree(null);

      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBeNull();
      // Root remains the restore target so switch-back lands on root.
      expect(state.restoreWorktreeId).toBe("wt-root");
    });

    it("re-selecting the already-active worktree as a user action upgrades it to durable", () => {
      // Worktree became active only via focus promotion (no durable selection).
      useWorktreeSelectionStore.getState().selectWorktree("wt-temp", { source: "focus" });
      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBeNull();

      // User then deliberately clicks the same worktree.
      useWorktreeSelectionStore.getState().selectWorktree("wt-temp");

      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBe("wt-temp");
    });

    it("setActiveWorktree(null) leaves an already-null restore target untouched", () => {
      // A worktree became active only via focus promotion; no durable selection
      // was ever made.
      useWorktreeSelectionStore.getState().selectWorktree("wt-temp", { source: "focus" });
      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBeNull();

      // The incidentally-active worktree is removed.
      useWorktreeSelectionStore.getState().setActiveWorktree(null);

      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBeNull();
    });

    // A worktree-less workspace clearing its inherited selection must not touch
    // the app-global slot, which is shared with the git-backed project that owns
    // the saved id (#11654).
    it("setActiveWorktree(null, { persist: false }) clears the session selection only", async () => {
      useWorktreeSelectionStore.getState().setActiveWorktree("wt-feature");
      // persistActiveWorktree defers its setState through a dynamic import, so
      // the seed's write must land before the mock is cleared.
      await vi.waitFor(() =>
        expect(appSetStateMock).toHaveBeenCalledWith({ activeWorktreeId: "wt-feature" })
      );
      appSetStateMock.mockClear();

      useWorktreeSelectionStore.getState().setActiveWorktree(null, { persist: false });
      await Promise.resolve();
      await Promise.resolve();

      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBeNull();
      // The durable pick and the persisted slot both survive, so returning to
      // the project that owns it still lands on wt-feature.
      expect(state.restoreWorktreeId).toBe("wt-feature");
      expect(appSetStateMock).not.toHaveBeenCalled();
    });

    it("reset clears the restore target", () => {
      useWorktreeSelectionStore.getState().selectWorktree("wt-x");
      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBe("wt-x");

      useWorktreeSelectionStore.getState().reset();

      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBeNull();
    });
  });

  describe("fleet scope", () => {
    it("enterFleetScope captures current activeWorktreeId and mints a token", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-active" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      const state = useWorktreeSelectionStore.getState();
      expect(state.isFleetScopeActive).toBe(true);
      expect(state._previousActiveWorktreeId).toBe("wt-active");
      expect(typeof token).toBe("string");
      expect(state._fleetScopeToken).toBe(token);
    });

    it("enterFleetScope is idempotent — repeated calls preserve the capture and return the same token", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-original" });
      const token1 = useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-changed" });
      const token2 = useWorktreeSelectionStore.getState().enterFleetScope();
      expect(useWorktreeSelectionStore.getState()._previousActiveWorktreeId).toBe("wt-original");
      expect(token2).toBe(token1);
    });

    it("exitFleetScope restores the previously captured activeWorktreeId", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-original" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.setState({ activeWorktreeId: null });
      useWorktreeSelectionStore.getState().exitFleetScope(token);
      const state = useWorktreeSelectionStore.getState();
      expect(state.isFleetScopeActive).toBe(false);
      expect(state._previousActiveWorktreeId).toBeNull();
      expect(state._fleetScopeToken).toBeNull();
      expect(state.activeWorktreeId).toBe("wt-original");
    });

    it("exitFleetScope with a stale token from a superseded scope is a no-op", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-first" });
      const staleToken = useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.getState().exitFleetScope(staleToken);
      // A fresh scope is entered, minting a new token.
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-second" });
      const liveToken = useWorktreeSelectionStore.getState().enterFleetScope();
      expect(liveToken).not.toBe(staleToken);

      // The stale exit (e.g. its async caller fired late) must not tear down
      // the live scope or restore against the wrong worktree.
      useWorktreeSelectionStore.setState({ activeWorktreeId: null });
      useWorktreeSelectionStore.getState().exitFleetScope(staleToken);
      const state = useWorktreeSelectionStore.getState();
      expect(state.isFleetScopeActive).toBe(true);
      expect(state._fleetScopeToken).toBe(liveToken);
      expect(state.activeWorktreeId).toBeNull();
    });

    it("exitFleetScope persists the restored activeWorktreeId", async () => {
      // Unique id to avoid module-level persistActiveWorktree dedup bleeding
      // from earlier tests that touched "wt-original" via setActiveWorktree.
      const restoreId = "wt-fleet-exit-persist";
      useWorktreeSelectionStore.setState({ activeWorktreeId: restoreId });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.setState({ activeWorktreeId: null });
      appSetStateMock.mockClear();
      useWorktreeSelectionStore.getState().exitFleetScope(token);
      // persistActiveWorktree loads the clients module via dynamic import,
      // so the setState call is deferred to a microtask.
      await Promise.resolve();
      await Promise.resolve();
      expect(appSetStateMock).toHaveBeenCalledWith({ activeWorktreeId: restoreId });
    });

    it("exitFleetScope reapplies terminal streaming policy for the restored worktree", () => {
      setMockTerminals([
        { id: "term-a", worktreeId: "wt-original", location: "grid" },
        { id: "term-b", worktreeId: "wt-other", location: "grid" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-original" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.setState({ activeWorktreeId: null });
      applyRendererPolicyMock.mockClear();
      useWorktreeSelectionStore.getState().exitFleetScope(token);
      expect(applyRendererPolicyMock).toHaveBeenCalledWith("term-a", TerminalRefreshTier.VISIBLE);
      expect(applyRendererPolicyMock).toHaveBeenCalledWith(
        "term-b",
        TerminalRefreshTier.BACKGROUND
      );
    });

    it("exitFleetScope is a no-op when scope is not active", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-current" });
      useWorktreeSelectionStore
        .getState()
        .exitFleetScope("orphan-token" as unknown as FleetScopeToken);
      const state = useWorktreeSelectionStore.getState();
      expect(state.isFleetScopeActive).toBe(false);
      expect(state.activeWorktreeId).toBe("wt-current");
    });

    it("preserves the durable restore selection across a fleet-scope cycle after a focus promotion (#9512)", () => {
      // User deliberately selects root, then a temp worktree gains focus
      // (incidental). The durable selection is root; the active is temp.
      useWorktreeSelectionStore.getState().selectWorktree("wt-root");
      useWorktreeSelectionStore.getState().selectWorktree("wt-temp", { source: "focus" });
      expect(useWorktreeSelectionStore.getState().activeWorktreeId).toBe("wt-temp");
      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBe("wt-root");

      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      useWorktreeSelectionStore.getState().exitFleetScope(token);

      // Exiting scope restores the pre-scope active worktree, but the durable
      // restore target must remain root so switch-back lands on root.
      const state = useWorktreeSelectionStore.getState();
      expect(state.activeWorktreeId).toBe("wt-temp");
      expect(state.restoreWorktreeId).toBe("wt-root");
    });

    it("enterFleetScope clears any active maximize so the scope grid is visible", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-with-maximize" });
      terminalStoreState.maximizedId = "term-maxed";
      terminalStoreState.maximizeTarget = { type: "panel", id: "term-maxed" };
      terminalStoreState.preMaximizeLayout = {
        gridCols: 2,
        gridItemCount: 2,
        worktreeId: "wt-with-maximize",
      };

      useWorktreeSelectionStore.getState().enterFleetScope();

      expect(panelSetStateMock).toHaveBeenCalledWith({
        maximizedId: null,
        maximizeTarget: null,
        preMaximizeLayout: null,
      });
      expect(terminalStoreState.maximizedId).toBeNull();
      expect(terminalStoreState.maximizeTarget).toBeNull();
      expect(terminalStoreState.preMaximizeLayout).toBeNull();
    });

    it("exitFleetScope clears any lingering preMaximizeLayout snapshot", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre-scope" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();

      terminalStoreState.preMaximizeLayout = {
        gridCols: 3,
        gridItemCount: 3,
        worktreeId: "wt-pre-scope",
      };
      panelSetStateMock.mockClear();

      useWorktreeSelectionStore.getState().exitFleetScope(token);

      // Exit now reconciles the whole trio for the restored worktree (#11183),
      // so the stale snapshot is replaced rather than merely nulled on its own.
      expect(panelSetStateMock).toHaveBeenCalledWith(
        expect.objectContaining({ preMaximizeLayout: null })
      );
      expect(terminalStoreState.preMaximizeLayout).toBeNull();
    });

    it("enterFleetScope clears maximize in-tick so a later user maximize is preserved", async () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-race" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      // Post-#8402 the maximize-clear is synchronous — it has already fired by
      // the time enterFleetScope() returns. No deferred .then() lingers.
      useWorktreeSelectionStore.getState().exitFleetScope(token);

      // The user manually re-maximizes a panel after the enter/exit cycle.
      terminalStoreState.maximizedId = "term-user-maxed";
      terminalStoreState.maximizeTarget = { type: "panel", id: "term-user-maxed" };
      panelSetStateMock.mockClear();

      // Proof-by-drain: flush the microtask queue to prove no deferred .then()
      // from the old dynamic-import path is still pending to wipe the maximize.
      await Promise.resolve();
      await Promise.resolve();

      expect(panelSetStateMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ maximizedId: null })
      );
      expect(terminalStoreState.maximizedId).toBe("term-user-maxed");
    });

    it("exitFleetScope focuses the primary armed terminal when it lives in the restore worktree", () => {
      setMockTerminals([
        { id: "term-active", worktreeId: "wt-pre", location: "grid" },
        { id: "term-primary", worktreeId: "wt-pre", location: "grid" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      lastArmedIdForFleet = "term-primary";
      setFocusedMock.mockClear();

      useWorktreeSelectionStore.getState().exitFleetScope(token);

      expect(setFocusedMock).toHaveBeenCalledWith("term-primary");
      lastArmedIdForFleet = null;
    });

    it("exitFleetScope does not call setFocused when lastArmedId is null", () => {
      setMockTerminals([{ id: "term-active", worktreeId: "wt-pre", location: "grid" }]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      lastArmedIdForFleet = null;
      setFocusedMock.mockClear();

      useWorktreeSelectionStore.getState().exitFleetScope(token);

      expect(setFocusedMock).not.toHaveBeenCalled();
    });

    it("exitFleetScope does not focus a cross-worktree primary — avoids orchestrator switch-back", () => {
      // Restoring `activeWorktreeId` to `wt-pre` then focusing a terminal in
      // `wt-other` would trigger rendererStoreOrchestrator's focusedId
      // subscription, which calls selectWorktree(terminal.worktreeId) and
      // undoes the scope-exit restore.
      setMockTerminals([
        { id: "term-active", worktreeId: "wt-pre", location: "grid" },
        { id: "term-primary", worktreeId: "wt-other", location: "grid" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      lastArmedIdForFleet = "term-primary";
      setFocusedMock.mockClear();

      useWorktreeSelectionStore.getState().exitFleetScope(token);

      expect(setFocusedMock).not.toHaveBeenCalledWith("term-primary");
      lastArmedIdForFleet = null;
    });

    it("exitFleetScope skips focus restore when the primary terminal is trashed", () => {
      setMockTerminals([
        { id: "term-active", worktreeId: "wt-pre", location: "grid" },
        { id: "term-primary", worktreeId: "wt-pre", location: "trash" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      lastArmedIdForFleet = "term-primary";
      setFocusedMock.mockClear();

      useWorktreeSelectionStore.getState().exitFleetScope(token);

      expect(setFocusedMock).not.toHaveBeenCalled();
      lastArmedIdForFleet = null;
    });

    it("exitFleetScope skips focus restore when the primary terminal is docked", () => {
      setMockTerminals([
        { id: "term-active", worktreeId: "wt-pre", location: "grid" },
        { id: "term-primary", worktreeId: "wt-pre", location: "dock" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre" });
      const token = useWorktreeSelectionStore.getState().enterFleetScope();
      lastArmedIdForFleet = "term-primary";
      setFocusedMock.mockClear();

      useWorktreeSelectionStore.getState().exitFleetScope(token);

      expect(setFocusedMock).not.toHaveBeenCalled();
      lastArmedIdForFleet = null;
    });

    it("enterFleetScope pins armed cross-worktree terminals to VISIBLE", () => {
      setMockTerminals([
        { id: "term-active", worktreeId: "wt-pre-scope", location: "grid" },
        { id: "term-armed-remote", worktreeId: "wt-other", location: "grid" },
        { id: "term-idle-remote", worktreeId: "wt-other", location: "grid" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-pre-scope" });
      armedIdsForFleet = new Set(["term-armed-remote"]);
      applyRendererPolicyMock.mockClear();

      useWorktreeSelectionStore.getState().enterFleetScope();

      expect(applyRendererPolicyMock).toHaveBeenCalledWith(
        "term-active",
        TerminalRefreshTier.VISIBLE
      );
      expect(applyRendererPolicyMock).toHaveBeenCalledWith(
        "term-armed-remote",
        TerminalRefreshTier.VISIBLE
      );
      expect(applyRendererPolicyMock).toHaveBeenCalledWith(
        "term-idle-remote",
        TerminalRefreshTier.BACKGROUND
      );
      expect(wakeMock).toHaveBeenCalledWith("term-active");
      expect(wakeMock).toHaveBeenCalledWith("term-armed-remote");
      expect(wakeMock).not.toHaveBeenCalledWith("term-idle-remote");
      armedIdsForFleet = new Set();
    });
  });

  describe("per-worktree maximize (#11183)", () => {
    /** Put `panelId` on screen full-size in whichever worktree is active. */
    function maximizePanel(panelId: string, layout?: MockPreMaximizeLayout) {
      terminalStoreState.maximizedId = panelId;
      terminalStoreState.maximizeTarget = { type: "panel", id: panelId };
      terminalStoreState.preMaximizeLayout = layout ?? null;
    }
    function maximizeGroup(panelId: string, groupId: string) {
      terminalStoreState.maximizedId = panelId;
      terminalStoreState.maximizeTarget = { type: "group", id: groupId };
      terminalStoreState.preMaximizeLayout = null;
    }
    function stashedFor(worktreeId: string) {
      return useWorktreeSelectionStore.getState().maximizeByWorktree.get(worktreeId);
    }
    /** Two worktrees, one grid panel each. */
    function twoWorktrees() {
      setMockTerminals([
        { id: "a1", worktreeId: "wt-a", location: "grid" },
        { id: "a2", worktreeId: "wt-a", location: "grid" },
        { id: "b1", worktreeId: "wt-b", location: "grid" },
        { id: "b2", worktreeId: "wt-b", location: "grid" },
      ]);
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-a" });
    }

    it("clears the maximize when switching to a worktree that doesn't own the panel", () => {
      twoWorktrees();
      maximizePanel("a1");

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      // The whole bug: leaving `a1` in the flat fields makes ContentGrid take
      // its maximize branch and find nothing in wt-b's grid — a blank screen.
      expect(terminalStoreState.maximizedId).toBeNull();
      expect(terminalStoreState.maximizeTarget).toBeNull();
    });

    it("restores each worktree's own maximize across a round trip", () => {
      twoWorktrees();
      maximizePanel("a1", { gridCols: 3, gridItemCount: 4, worktreeId: "wt-a" });

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");
      maximizePanel("b1");
      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      expect(terminalStoreState.maximizedId).toBe("a1");
      expect(terminalStoreState.maximizeTarget).toEqual({ type: "panel", id: "a1" });
      // The column count captured before wt-a maximized rides along, so
      // unmaximizing here restores wt-a's layout rather than recomputing it.
      expect(terminalStoreState.preMaximizeLayout).toMatchObject({
        gridCols: 3,
        worktreeId: "wt-a",
      });

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");
      expect(terminalStoreState.maximizedId).toBe("b1");
    });

    it("moves a worktree's maximize out of the map once it is active", () => {
      twoWorktrees();
      maximizePanel("a1");

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");
      expect(stashedFor("wt-a")?.maximizedId).toBe("a1");

      useWorktreeSelectionStore.getState().selectWorktree("wt-a");
      // A worktree's maximize lives in exactly one place. Now that wt-a is
      // active again the flat fields own it; a lingering slot would resurrect a
      // stale maximize the next time wt-a is switched into.
      expect(stashedFor("wt-a")).toBeUndefined();
    });

    it("writes the maximize trio to the panel store exactly once per switch", () => {
      twoWorktrees();
      maximizePanel("a1", { gridCols: 2, gridItemCount: 3, worktreeId: "wt-a" });
      panelSetStateMock.mockClear();
      // Zustand notifies subscribers on every setState, so a partial write
      // followed by a corrective one still exposes a frame where the trio is
      // half-applied. Dropping only the id strands the target and the next
      // toggleMaximize reads it as an unmaximize request (#9935).
      const activeWhenPatched: (string | null)[] = [];
      panelSetStateMock.mockImplementation((patch: Record<string, unknown>) => {
        activeWhenPatched.push(useWorktreeSelectionStore.getState().activeWorktreeId);
        Object.assign(terminalStoreState, patch);
      });

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      expect(panelSetStateMock).toHaveBeenCalledTimes(1);
      expect(panelSetStateMock).toHaveBeenCalledWith({
        maximizedId: null,
        maximizeTarget: null,
        preMaximizeLayout: null,
      });
      // The worktree store is written first, so anything the panel-store write
      // wakes already sees the incoming worktree rather than the outgoing one.
      expect(activeWhenPatched).toEqual(["wt-b"]);
    });

    it("leaves the live maximize alone when re-activating the current worktree", () => {
      twoWorktrees();
      maximizePanel("a1");
      const mapBefore = useWorktreeSelectionStore.getState().maximizeByWorktree;
      panelSetStateMock.mockClear();

      useWorktreeSelectionStore.getState().setActiveWorktree("wt-a");

      // A no-op re-activation must not round-trip the live maximize through the
      // map — an identity swap that happened to work would still churn state.
      expect(panelSetStateMock).not.toHaveBeenCalled();
      expect(useWorktreeSelectionStore.getState().maximizeByWorktree).toBe(mapBefore);
      expect(terminalStoreState.maximizedId).toBe("a1");
    });

    it("setActiveWorktree isolates and restores maximize just like selectWorktree", () => {
      twoWorktrees();
      maximizePanel("a1", { gridCols: 3, gridItemCount: 4, worktreeId: "wt-a" });

      useWorktreeSelectionStore.getState().setActiveWorktree("wt-b");

      // Both switch entry points must swap: setActiveWorktree is the
      // programmatic activation path (worktree created, restored, removed).
      expect(terminalStoreState.maximizedId).toBeNull();
      expect(terminalStoreState.maximizeTarget).toBeNull();
      expect(stashedFor("wt-a")?.maximizedId).toBe("a1");

      useWorktreeSelectionStore.getState().setActiveWorktree("wt-a");

      expect(terminalStoreState.maximizedId).toBe("a1");
      expect(terminalStoreState.preMaximizeLayout).toMatchObject({ gridCols: 3, gridItemCount: 4 });
      expect(stashedFor("wt-a")).toBeUndefined();
    });

    it("setActiveWorktree(null) stashes the outgoing maximize and clears the grid", () => {
      twoWorktrees();
      maximizePanel("a1");

      useWorktreeSelectionStore.getState().setActiveWorktree(null);

      expect(terminalStoreState.maximizedId).toBeNull();
      expect(stashedFor("wt-a")?.maximizedId).toBe("a1");

      useWorktreeSelectionStore.getState().setActiveWorktree("wt-a");
      expect(terminalStoreState.maximizedId).toBe("a1");
    });

    it("does not stash a half-populated maximize pair", () => {
      twoWorktrees();
      // Layout undo restores `maximizedId` without `maximizeTarget`
      // (layoutUndoStore's snapshot omits the target entirely), so the flat
      // fields can legitimately hold one half of the pair. ContentGrid needs
      // both, so half a pair is not a maximize and must not become one.
      terminalStoreState.maximizedId = "a1";
      terminalStoreState.maximizeTarget = null;

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      expect(stashedFor("wt-a")).toBeUndefined();
    });

    it("clears a stash whose target id disagrees with the maximized panel", () => {
      twoWorktrees();
      // Same desync source: a target pointing at a different panel than
      // `maximizedId` cannot resolve to one thing on screen.
      terminalStoreState.maximizedId = "a1";
      terminalStoreState.maximizeTarget = { type: "panel", id: "a2" };

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");
      useWorktreeSelectionStore.getState().selectWorktree("wt-a");

      expect(terminalStoreState.maximizedId).toBeNull();
      expect(terminalStoreState.maximizeTarget).toBeNull();
    });

    it("stashes nothing for a worktree that was left unmaximized", () => {
      twoWorktrees();
      // `exitMaximize` deliberately preserves preMaximizeLayout, so a worktree
      // can be left with a layout snapshot and no maximize. That is not a
      // maximize and must not become one on the way back.
      terminalStoreState.preMaximizeLayout = { gridCols: 4, gridItemCount: 4, worktreeId: "wt-a" };

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      expect(stashedFor("wt-a")).toBeUndefined();
      expect(terminalStoreState.preMaximizeLayout).toBeNull();
    });

    it("replaces the map reference on every write so subscribers are notified", () => {
      twoWorktrees();
      maximizePanel("a1");
      const before = useWorktreeSelectionStore.getState().maximizeByWorktree;

      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      // Zustand 5 only notifies on a new reference — an in-place Map.set() is
      // invisible to selectors.
      expect(useWorktreeSelectionStore.getState().maximizeByWorktree).not.toBe(before);
    });

    it("reset drops every stashed maximize", () => {
      twoWorktrees();
      maximizePanel("a1");
      useWorktreeSelectionStore.getState().selectWorktree("wt-b");

      useWorktreeSelectionStore.getState().reset();

      expect(useWorktreeSelectionStore.getState().maximizeByWorktree.size).toBe(0);
    });

    describe("stale stashes are never written back", () => {
      /** Maximize a1 in wt-a, then leave — wt-a's maximize is now stashed. */
      function stashWtA() {
        twoWorktrees();
        maximizePanel("a1");
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
      }

      it.each([
        ["the panel was trashed", () => (terminalStoreState.panelsById["a1"]!.location = "trash")],
        ["the panel was docked", () => (terminalStoreState.panelsById["a1"]!.location = "dock")],
        [
          "the panel was backgrounded",
          () => (terminalStoreState.panelsById["a1"]!.location = "background"),
        ],
        [
          "the panel moved to another worktree",
          () => (terminalStoreState.panelsById["a1"]!.worktreeId = "wt-b"),
        ],
        [
          "the panel is gone entirely",
          () => setMockTerminals([{ id: "b1", worktreeId: "wt-b", location: "grid" }]),
        ],
      ])("clears rather than restoring when %s", (_case, invalidate) => {
        stashWtA();
        invalidate();

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        // Restoring any of these blanks the grid all over again: none of them
        // can satisfy ContentGrid's maximize branch.
        expect(terminalStoreState.maximizedId).toBeNull();
        expect(terminalStoreState.maximizeTarget).toBeNull();
        expect(stashedFor("wt-a")).toBeUndefined();
      });

      it("drops a foreign layout snapshot but keeps the maximize itself", () => {
        twoWorktrees();
        maximizePanel("a1", { gridCols: 5, gridItemCount: 2, worktreeId: "wt-b" });

        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        expect(terminalStoreState.maximizedId).toBe("a1");
        expect(terminalStoreState.preMaximizeLayout).toBeNull();
      });
    });

    describe("group targets", () => {
      function groupedWtA(panelIds: string[], location: "grid" | "dock" = "grid") {
        twoWorktrees();
        terminalStoreState.tabGroups.set("g1", {
          id: "g1",
          location,
          worktreeId: "wt-a",
          activeTabId: panelIds[0]!,
          panelIds,
        });
        maximizeGroup("a1", "g1");
      }

      it("restores a maximized group", () => {
        groupedWtA(["a1", "a2"]);

        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        // Load-bearing: without the swap the group maximize simply leaks into
        // wt-b and the round-trip below would "pass" without proving anything.
        expect(terminalStoreState.maximizeTarget).toBeNull();
        expect(stashedFor("wt-a")?.maximizeTarget).toEqual({ type: "group", id: "g1" });

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        expect(terminalStoreState.maximizeTarget).toEqual({ type: "group", id: "g1" });
        expect(terminalStoreState.maximizedId).toBe("a1");
      });

      it("clears when the group belongs to another worktree", () => {
        groupedWtA(["a1", "a2"]);
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        terminalStoreState.tabGroups.get("g1")!.worktreeId = "wt-b";

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        expect(terminalStoreState.maximizeTarget).toBeNull();
      });

      it("clears when the group no longer contains the maximized panel", () => {
        groupedWtA(["a1", "a2"]);
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        // a1 was pulled out of the group while wt-a was inactive.
        terminalStoreState.tabGroups.get("g1")!.panelIds = ["a2", "a3"];

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        expect(terminalStoreState.maximizeTarget).toBeNull();
        expect(terminalStoreState.maximizedId).toBeNull();
      });

      it("downgrades to a panel maximize when the group shrank to one member", () => {
        groupedWtA(["a1", "a2"]);
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        terminalStoreState.tabGroups.get("g1")!.panelIds = ["a1"];

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        // A one-member group renders no tab strip, so the surviving panel is
        // still shown — just as a plain panel maximize.
        expect(terminalStoreState.maximizeTarget).toEqual({ type: "panel", id: "a1" });
      });

      it("clears when the group dissolved while the worktree was inactive", () => {
        groupedWtA(["a1", "a2"]);
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        terminalStoreState.tabGroups.delete("g1");

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        expect(terminalStoreState.maximizeTarget).toBeNull();
      });

      it("clears when the group moved to the dock", () => {
        groupedWtA(["a1", "a2"]);
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        terminalStoreState.tabGroups.get("g1")!.location = "dock";

        useWorktreeSelectionStore.getState().selectWorktree("wt-a");

        // ContentGrid only ever resolves grid groups — a docked one renders as
        // an empty group and blanks the screen.
        expect(terminalStoreState.maximizeTarget).toBeNull();
      });
    });

    describe("focus promotions reveal the panel they promoted for", () => {
      /** wt-b has b1 maximized and stashed; wt-a is active. */
      function stashWtB() {
        twoWorktrees();
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        maximizePanel("b1");
        useWorktreeSelectionStore.getState().selectWorktree("wt-a");
      }

      it("does not bury the panel a focus promotion was fired to reveal", () => {
        stashWtB();
        // A draft/spawn lands on b2 and focuses it, which promotes wt-b. Its
        // stashed maximize covers b1 — restoring it would hide b2 behind a
        // fullscreen b1, defeating the reveal (useTypeAnywhere, panelSpawning,
        // recipeStore all rely on this).
        terminalStoreState.focusedId = "b2";

        useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });

        expect(terminalStoreState.maximizedId).toBeNull();
        expect(stashedFor("wt-b")).toBeUndefined();
      });

      it("restores when the promotion targets the maximized panel itself", () => {
        stashWtB();
        expect(terminalStoreState.maximizedId).toBeNull();
        // Navigating straight back to b1 (quick switcher, HelpPanel): the
        // maximize *is* how b1 gets revealed, so dropping it would silently
        // destroy the user's maximize.
        terminalStoreState.focusedId = "b1";

        useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });

        expect(terminalStoreState.maximizedId).toBe("b1");
      });

      it("drops the stash when a promotion arrives with no focused panel", () => {
        stashWtB();
        terminalStoreState.focusedId = null;

        useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });

        // Nothing to reveal means nothing proves the maximize still serves the
        // user's intent — fall back to the visible grid rather than guessing.
        expect(terminalStoreState.maximizedId).toBeNull();
        expect(stashedFor("wt-b")).toBeUndefined();
      });

      describe("group stashes", () => {
        function stashGroupedWtB() {
          twoWorktrees();
          useWorktreeSelectionStore.getState().selectWorktree("wt-b");
          terminalStoreState.tabGroups.set("g2", {
            id: "g2",
            location: "grid",
            worktreeId: "wt-b",
            activeTabId: "b1",
            panelIds: ["b1", "b2"],
          });
          maximizeGroup("b1", "g2");
          useWorktreeSelectionStore.getState().selectWorktree("wt-a");
        }

        it("restores when the promotion targets a member of the maximized group", () => {
          stashGroupedWtB();
          expect(terminalStoreState.maximizeTarget).toBeNull();
          // b2 is a tab inside the maximized group, so the group shows it.
          terminalStoreState.focusedId = "b2";

          useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });

          expect(terminalStoreState.maximizeTarget).toEqual({ type: "group", id: "g2" });
        });

        it("drops the stash when the promotion targets a panel outside the group", () => {
          stashGroupedWtB();
          setMockTerminals([
            ...Object.values(terminalStoreState.panelsById),
            { id: "b3", worktreeId: "wt-b", location: "grid" },
          ]);
          // b3 is not in the group, so a maximized g2 would hide it.
          terminalStoreState.focusedId = "b3";

          useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });

          expect(terminalStoreState.maximizeTarget).toBeNull();
          expect(stashedFor("wt-b")).toBeUndefined();
        });
      });
    });

    describe("fleet scope", () => {
      it("leaves parked maximizes untouched while scoped", () => {
        twoWorktrees();
        maximizePanel("a1");
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        const token = useWorktreeSelectionStore.getState().enterFleetScope();

        // The fleet grid shows armed panels from every worktree, so focusing one
        // promotes its worktree. That must not consume wt-a's parked maximize:
        // the user never left the fleet view, and returning to wt-a later still
        // owes them their maximized panel.
        terminalStoreState.focusedId = "a1";
        useWorktreeSelectionStore.getState().selectWorktree("wt-a", { source: "focus" });

        expect(stashedFor("wt-a")?.maximizedId).toBe("a1");
        expect(terminalStoreState.maximizedId).toBeNull();

        useWorktreeSelectionStore.getState().exitFleetScope(token);
        useWorktreeSelectionStore.getState().selectWorktree("wt-a");
        expect(terminalStoreState.maximizedId).toBe("a1");
      });

      it("clears the flat trio on a scoped switch so an empty armed set can't blank the grid", () => {
        twoWorktrees();
        const token = useWorktreeSelectionStore.getState().enterFleetScope();
        // Maximize inside scope (terminal.maximize has no fleet guard), then let
        // a focus promotion move the active worktree out from under it.
        maximizePanel("a1");
        terminalStoreState.focusedId = "b1";

        useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });

        // The fleet branch only renders while the armed set is non-empty
        // (`isFleetScopeRender`), so clearing the fleet selection without leaving
        // scope falls through to the maximize branch. A trio still pointing at
        // wt-a's panel would resolve against wt-b's grid and render nothing.
        expect(terminalStoreState.maximizedId).toBeNull();
        expect(terminalStoreState.maximizeTarget).toBeNull();
        useWorktreeSelectionStore.getState().exitFleetScope(token);
      });

      it("does not strand a foreign maximize when scope exits after a promotion", () => {
        twoWorktrees();
        const token = useWorktreeSelectionStore.getState().enterFleetScope();

        // Inside the fleet view: focus promotes wt-b, then the user maximizes.
        // `terminal.maximize` has no fleet guard, so the flat trio now describes
        // wt-b even though the pre-scope worktree is wt-a.
        terminalStoreState.focusedId = "b1";
        useWorktreeSelectionStore.getState().selectWorktree("wt-b", { source: "focus" });
        maximizePanel("b1");

        useWorktreeSelectionStore.getState().exitFleetScope(token);

        // Exit snaps activeWorktreeId back to wt-a. Leaving b1 in the flat trio
        // would make ContentGrid hunt for it among wt-a's panels and render
        // nothing — the original #11183 blank grid, via the back door.
        expect(useWorktreeSelectionStore.getState().activeWorktreeId).toBe("wt-a");
        expect(terminalStoreState.maximizedId).toBeNull();
        expect(terminalStoreState.maximizeTarget).toBeNull();
      });

      it("a quiet scope round-trip leaves the grid unmaximized and other parks intact", () => {
        twoWorktrees();
        // wt-b has a parked maximize; wt-a is active and maximized.
        useWorktreeSelectionStore.getState().selectWorktree("wt-b");
        maximizePanel("b1");
        useWorktreeSelectionStore.getState().selectWorktree("wt-a");
        maximizePanel("a1");

        const token = useWorktreeSelectionStore.getState().enterFleetScope();
        // Entry discards the *active* worktree's maximize, as it always has.
        expect(terminalStoreState.maximizedId).toBeNull();

        useWorktreeSelectionStore.getState().exitFleetScope(token);

        expect(useWorktreeSelectionStore.getState().activeWorktreeId).toBe("wt-a");
        expect(terminalStoreState.maximizedId).toBeNull();
        // ...but an inactive worktree's park is none of fleet scope's business.
        expect(stashedFor("wt-b")?.maximizedId).toBe("b1");
      });
    });
  });

  const appError = (code: string, message: string) => new Error(`[AppError|${code}] ${message}`);

  async function drain(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function activeWrites(): unknown[] {
    return appSetStateMock.mock.calls
      .map(([payload]) => payload as Record<string, unknown>)
      .filter((payload) => "activeWorktreeId" in payload)
      .map((payload) => payload.activeWorktreeId);
  }

  function mruWrites(): unknown[] {
    return appSetStateMock.mock.calls
      .map(([payload]) => payload as Record<string, unknown>)
      .filter((payload) => "mruList" in payload)
      .map((payload) => payload.mruList);
  }

  let unique = 0;
  /** Ids fresh per test, so the store's module-level "already saved" memory never dedupes them. */
  const id = (name: string) => `${name}-${++unique}`;

  describe("worktreeStore host-owned saves", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      appSetStateMock.mockResolvedValue(undefined);
      _resetTerminalInputGateForTesting();
      _resetHostOwnedWritesForTesting();
      useWorktreeSelectionStore.getState().reset();
    });

    afterEach(() => {
      _resetHostOwnedWritesForTesting();
      _resetTerminalInputGateForTesting();
    });

    it("a local view saves and reports a real failure as before", async () => {
      const wt = id("wt");
      appSetStateMock.mockRejectedValueOnce(new Error("EACCES"));
      useWorktreeSelectionStore.getState().setActiveWorktree(wt);
      await drain();
      expect(activeWrites()).toEqual([wt]);
      expect(logErrorWithContextMock).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ operation: "persist_active_worktree", errorType: "filesystem" })
      );
    });

    it("makes no active-worktree or MRU save while another screen drives the project", async () => {
      setLeaseInputBlock({ kind: "driven-elsewhere", driverName: "laptop", projectId: "proj-1" });
      useWorktreeSelectionStore.getState().setActiveWorktree(id("wt"));
      void persistMruList([id("mru")]);
      await drain();
      expect(appSetStateMock).not.toHaveBeenCalled();
      expect(logErrorWithContextMock).not.toHaveBeenCalled();
    });

    it("doesn't log a DRIVEN_ELSEWHERE refusal as an error", async () => {
      appSetStateMock.mockRejectedValue(
        appError("DRIVEN_ELSEWHERE", "app:set-state changes proj-1, which another window drives")
      );
      useWorktreeSelectionStore.getState().setActiveWorktree(id("wt"));
      void persistMruList([id("mru")]);
      await drain();
      expect(appSetStateMock).toHaveBeenCalledTimes(2);
      expect(logErrorWithContextMock).not.toHaveBeenCalled();
    });

    it("flushes the latest save lost to a reconnect once the link is back", async () => {
      let releaseBarrier!: () => void;
      setHostOwnedWriteFlushBarrier(() => new Promise<void>((r) => (releaseBarrier = r)));
      const [first, second] = [id("wt"), id("wt")];
      const list = [id("mru")];
      appSetStateMock.mockRejectedValue(
        appError("HOST_DISCONNECTED", "Link to host closed: host e2e-host is connecting")
      );
      setHostInputBlock({ kind: "disconnected", hostName: "e2e-host" });
      // The first write went out as the link dropped; the second waits for it.
      setHostInputBlock(null);
      useWorktreeSelectionStore.getState().setActiveWorktree(first);
      void persistMruList(list);
      await drain();
      setHostInputBlock({ kind: "disconnected", hostName: "e2e-host" });
      useWorktreeSelectionStore.getState().setActiveWorktree(second);
      await drain();
      expect(logErrorWithContextMock).not.toHaveBeenCalled();
      expect(activeWrites()).toEqual([first]);

      appSetStateMock.mockResolvedValue(undefined);
      setHostInputBlock(null);
      await drain();
      // Not before the lease is re-read and a fresh session's rehydrate is done.
      expect(activeWrites()).toEqual([first]);
      releaseBarrier();
      await drain();
      expect(activeWrites()).toEqual([first, second]);
      expect(mruWrites()).toEqual([list, list]);
    });

    it("resolves once the MRU write settles, and a repeat of the pending list waits on that write (#15651)", async () => {
      let release!: () => void;
      appSetStateMock.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
      const list = [id("mru")];
      let firstSettled = false;
      let repeatSettled = false;
      void persistMruList(list).then(() => (firstSettled = true));
      void persistMruList([...list]).then(() => (repeatSettled = true));
      await drain();
      expect(mruWrites()).toEqual([list]);
      expect(firstSettled).toBe(false);
      expect(repeatSettled).toBe(false);

      release();
      await drain();
      expect(firstSettled).toBe(true);
      expect(repeatSettled).toBe(true);
    });

    it("resolves rather than rejects when the MRU write fails", async () => {
      appSetStateMock.mockRejectedValueOnce(new Error("EACCES"));
      await expect(persistMruList([id("mru")])).resolves.toBeUndefined();
      expect(logErrorWithContextMock).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ operation: "persist_mru_list" })
      );
    });

    it("drops a save held through a reconnect when someone else took the project over", async () => {
      const wt = id("wt");
      setHostInputBlock({ kind: "disconnected", hostName: "e2e-host" });
      useWorktreeSelectionStore.getState().setActiveWorktree(wt);
      void persistMruList([id("mru")]);
      await drain();
      // The lease refresh after reconnecting learns of the takeover.
      setHostOwnedWriteFlushBarrier(async () =>
        setLeaseInputBlock({ kind: "driven-elsewhere", driverName: "laptop", projectId: "proj-1" })
      );
      setHostInputBlock(null);
      await drain();
      expect(appSetStateMock).not.toHaveBeenCalled();
    });

    it("a switch back to the saved worktree cancels a held switch away from it", async () => {
      const [home, away] = [id("wt"), id("wt")];
      useWorktreeSelectionStore.getState().setActiveWorktree(home);
      await drain();
      setHostInputBlock({ kind: "disconnected", hostName: "e2e-host" });
      useWorktreeSelectionStore.getState().setActiveWorktree(away);
      await drain();
      useWorktreeSelectionStore.getState().setActiveWorktree(home);
      await drain();
      setHostInputBlock(null);
      await drain();
      expect(activeWrites()).toEqual([home]);
    });

    it("returning to the saved worktree while a different pick is in flight saves it again, and the lost pick never replays", async () => {
      const [home, away] = [id("wt"), id("wt")];
      useWorktreeSelectionStore.getState().setActiveWorktree(home);
      await drain();
      let loseAway!: (error: Error) => void;
      appSetStateMock.mockImplementationOnce(() => new Promise((_, reject) => (loseAway = reject)));
      useWorktreeSelectionStore.getState().setActiveWorktree(away);
      await drain();
      useWorktreeSelectionStore.getState().setActiveWorktree(home);
      await drain();
      setHostInputBlock({ kind: "disconnected", hostName: "e2e-host" });
      loseAway(appError("HOST_DISCONNECTED", "Link to host closed"));
      await drain();
      setHostInputBlock(null);
      await drain();
      expect(activeWrites()).toEqual([home, away, home]);
    });

    it("stops trusting what it last saved once another screen drove the project", async () => {
      const [home, driversPick] = [id("wt"), id("wt")];
      useWorktreeSelectionStore.getState().setActiveWorktree(home);
      await drain();
      setLeaseInputBlock({ kind: "driven-elsewhere", driverName: "laptop", projectId: "proj-1" });
      // Taking over reads the driver's pick back without saving it (the rehydrate).
      useWorktreeSelectionStore.getState().setActiveWorktree(driversPick, { persist: false });
      setLeaseInputBlock(null);
      useWorktreeSelectionStore.getState().setActiveWorktree(home);
      await drain();
      expect(activeWrites()).toEqual([home, home]);
    });

    it("repeating a pick that is still in flight keeps it eligible to be held if the link loses it", async () => {
      const wt = id("wt");
      let lose!: (error: Error) => void;
      appSetStateMock.mockImplementationOnce(() => new Promise((_, reject) => (lose = reject)));
      useWorktreeSelectionStore.getState().setActiveWorktree(wt);
      await drain();
      useWorktreeSelectionStore.getState().setActiveWorktree(wt, { persist: true });
      await drain();
      setHostInputBlock({ kind: "disconnected", hostName: "e2e-host" });
      lose(appError("HOST_DISCONNECTED", "Link to host closed"));
      await drain();
      setHostInputBlock(null);
      await drain();
      expect(activeWrites()).toEqual([wt, wt]);
    });
  });
});

function makeDeleted(overrides: Partial<DeletedWorktree> = {}): DeletedWorktree {
  return {
    id: "wt-1",
    title: "feature/x",
    path: "/repo/wt-1",
    deletedAt: 1000,
    expiresAt: null,
    holdReason: null,
    pinnedBeforeWorktreeId: null,
    ...overrides,
  };
}

function setPanels(
  entries: Array<{ id: string; worktreeId: string; location?: MockTerminal["location"] }>
): void {
  terminalStoreState.panelIdsByWorktreeId = {};
  terminalStoreState.panelsById = {};
  for (const entry of entries) {
    const location = entry.location ?? "grid";
    terminalStoreState.panelsById[entry.id] = {
      id: entry.id,
      worktreeId: entry.worktreeId,
      location,
    };
    const bucket = terminalStoreState.panelIdsByWorktreeId[entry.worktreeId];
    if (bucket) bucket.push(entry.id);
    else terminalStoreState.panelIdsByWorktreeId[entry.worktreeId] = [entry.id];
  }
}

describe("deleted worktrees", () => {
  beforeEach(() => {
    setPanels([]);
    recordSidebarWorktreeOrder([]);
    useWorktreeSelectionStore.getState().reset();
  });

  describe("getDeletedWorktreeTerminalIds", () => {
    it("returns only panels that dismissing would actually close", () => {
      setPanels([
        { id: "live", worktreeId: "wt-1" },
        { id: "docked", worktreeId: "wt-1", location: "dock" },
        { id: "trashed", worktreeId: "wt-1", location: "trash" },
        { id: "assistant", worktreeId: "wt-1", location: "overlay" },
        { id: "dialog", worktreeId: "wt-1", location: "dialog" },
        { id: "elsewhere", worktreeId: "wt-2" },
      ]);

      // Must mirror bulkTrashByWorktree's filter so the confirm's count matches
      // what confirming closes.
      expect(getDeletedWorktreeTerminalIds("wt-1")).toEqual(["live", "docked"]);
    });

    it("returns empty for a worktree with no panels", () => {
      setPanels([{ id: "a", worktreeId: "other" }]);
      expect(getDeletedWorktreeTerminalIds("wt-1")).toEqual([]);
    });
  });

  describe("placement anchor", () => {
    it("reports null for a worktree that was not visible", () => {
      recordSidebarWorktreeOrder(["a", "b"]);
      expect(getPinnedDeletedWorktreeAnchorId("hidden")).toBeNull();
    });
  });

  describe("addDeletedWorktree", () => {
    it("keeps the first record when the same id is added twice", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted({ deletedAt: 1000, pinnedBeforeWorktreeId: "first" }));
      store.addDeletedWorktree(makeDeleted({ deletedAt: 9999, pinnedBeforeWorktreeId: "second" }));

      const stored = useWorktreeSelectionStore.getState().deletedWorktrees.get("wt-1");
      expect(stored?.deletedAt).toBe(1000);
      expect(stored?.pinnedBeforeWorktreeId).toBe("first");
    });
  });

  describe("dismissDeletedWorktree", () => {
    it("removes the row", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted());
      store.dismissDeletedWorktree("wt-1");
      expect(useWorktreeSelectionStore.getState().deletedWorktrees.has("wt-1")).toBe(false);
    });

    it("leaves state untouched for an unknown id", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted());
      const before = useWorktreeSelectionStore.getState().deletedWorktrees;
      store.dismissDeletedWorktree("nope");
      expect(useWorktreeSelectionStore.getState().deletedWorktrees).toBe(before);
    });
  });

  describe("setDeletedWorktreeCleanupState", () => {
    it("moves the deadline and the hold reason in a single update", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted());

      const seen: Array<{ expiresAt: number | null; holdReason: string | null }> = [];
      const unsubscribe = useWorktreeSelectionStore.subscribe((state) => {
        const row = state.deletedWorktrees.get("wt-1");
        if (row) seen.push({ expiresAt: row.expiresAt, holdReason: row.holdReason });
      });
      store.setDeletedWorktreeCleanupState("wt-1", { expiresAt: 5_000, holdReason: "drag" });
      unsubscribe();

      // One emission carrying both fields — two sequential writes would publish a
      // torn frame (new deadline, stale reason) to every sidebar subscriber.
      expect(seen).toEqual([{ expiresAt: 5_000, holdReason: "drag" }]);
    });

    it("returns the same state when neither field changes", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted({ expiresAt: 5_000, holdReason: "agent" }));
      const before = useWorktreeSelectionStore.getState().deletedWorktrees;
      store.setDeletedWorktreeCleanupState("wt-1", { expiresAt: 5_000, holdReason: "agent" });

      // The sweep calls this every second; an unconditional clone would re-render
      // the whole sidebar at 1 Hz.
      expect(useWorktreeSelectionStore.getState().deletedWorktrees).toBe(before);
    });

    it("writes when only the hold reason changes", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted({ expiresAt: 5_000, holdReason: "drag" }));
      store.setDeletedWorktreeCleanupState("wt-1", { expiresAt: 5_000, holdReason: null });

      expect(
        useWorktreeSelectionStore.getState().deletedWorktrees.get("wt-1")?.holdReason
      ).toBeNull();
    });

    it("leaves state untouched for an unknown id", () => {
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted());
      const before = useWorktreeSelectionStore.getState().deletedWorktrees;
      store.setDeletedWorktreeCleanupState("nope", { expiresAt: 1, holdReason: null });
      expect(useWorktreeSelectionStore.getState().deletedWorktrees).toBe(before);
    });
  });

  describe("pruneDeletedWorktrees", () => {
    it("drops a row once its last terminal is gone", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.getState().addDeletedWorktree(makeDeleted());

      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set());
      expect(useWorktreeSelectionStore.getState().deletedWorktrees.has("wt-1")).toBe(true);

      setPanels([]);
      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set());
      expect(useWorktreeSelectionStore.getState().deletedWorktrees.has("wt-1")).toBe(false);
    });

    it("treats a terminal moved to another worktree as gone", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.getState().addDeletedWorktree(makeDeleted());

      setPanels([{ id: "t1", worktreeId: "wt-live" }]);
      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set(["wt-live"]));

      expect(useWorktreeSelectionStore.getState().deletedWorktrees.has("wt-1")).toBe(false);
    });

    it("treats trashing the last terminal as gone", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.getState().addDeletedWorktree(makeDeleted());

      setPanels([{ id: "t1", worktreeId: "wt-1", location: "trash" }]);
      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set());

      expect(useWorktreeSelectionStore.getState().deletedWorktrees.has("wt-1")).toBe(false);
    });

    it("drops a row whose id a live worktree reclaimed", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.getState().addDeletedWorktree(makeDeleted());

      // A workspace-host restart re-hydrates the worktree we had already
      // recorded as deleted; the real row owns the id from here on.
      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set(["wt-1"]));

      expect(useWorktreeSelectionStore.getState().deletedWorktrees.has("wt-1")).toBe(false);
    });

    it("keeps rows that still hold terminals", () => {
      setPanels([
        { id: "t1", worktreeId: "wt-1" },
        { id: "t2", worktreeId: "wt-2" },
      ]);
      const store = useWorktreeSelectionStore.getState();
      store.addDeletedWorktree(makeDeleted({ id: "wt-1" }));
      store.addDeletedWorktree(makeDeleted({ id: "wt-2" }));

      setPanels([{ id: "t2", worktreeId: "wt-2" }]);
      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set());

      const remaining = useWorktreeSelectionStore.getState().deletedWorktrees;
      expect(remaining.has("wt-1")).toBe(false);
      expect(remaining.has("wt-2")).toBe(true);
    });

    it("returns the same state object when nothing is stale", () => {
      setPanels([{ id: "t1", worktreeId: "wt-1" }]);
      useWorktreeSelectionStore.getState().addDeletedWorktree(makeDeleted());
      const before = useWorktreeSelectionStore.getState().deletedWorktrees;

      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set());

      expect(useWorktreeSelectionStore.getState().deletedWorktrees).toBe(before);
    });
  });

  describe("clearRestoreTarget", () => {
    it("demotes a matching durable restore target without touching the active selection", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1", restoreWorktreeId: "wt-1" });
      useWorktreeSelectionStore.getState().clearRestoreTarget("wt-1");

      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBeNull();
      expect(useWorktreeSelectionStore.getState().activeWorktreeId).toBe("wt-1");
    });

    it("no-ops when a different worktree is the restore target", () => {
      useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1", restoreWorktreeId: "wt-2" });
      useWorktreeSelectionStore.getState().clearRestoreTarget("wt-1");

      expect(useWorktreeSelectionStore.getState().restoreWorktreeId).toBe("wt-2");
    });

    it("scrubs a matching fleet-parked restore snapshot so scope exit can't resurrect it", () => {
      useWorktreeSelectionStore.setState({ _previousRestoreWorktreeId: "wt-1" });
      useWorktreeSelectionStore.getState().clearRestoreTarget("wt-1");

      expect(useWorktreeSelectionStore.getState()._previousRestoreWorktreeId).toBeNull();
    });
  });

  describe("deleted-worktree group expansion (#11260)", () => {
    function addRows(count: number): void {
      setPanels(Array.from({ length: count }, (_, i) => ({ id: `t${i}`, worktreeId: `wt-${i}` })));
      for (let i = 0; i < count; i++) {
        useWorktreeSelectionStore
          .getState()
          .addDeletedWorktree(makeDeleted({ id: `wt-${i}`, title: `feature/${i}` }));
      }
    }

    it("latches shut once dismissals drop the cohort below the threshold", () => {
      addRows(3);
      useWorktreeSelectionStore.getState().toggleDeletedWorktreeGroupExpanded();

      useWorktreeSelectionStore.getState().dismissDeletedWorktree("wt-0");
      // Two rows still form a group, so the expansion the user chose survives.
      expect(useWorktreeSelectionStore.getState().deletedWorktreeGroupExpanded).toBe(true);

      useWorktreeSelectionStore.getState().dismissDeletedWorktree("wt-1");
      expect(useWorktreeSelectionStore.getState().deletedWorktreeGroupExpanded).toBe(false);
    });

    it("latches shut when pruning empties the cohort", () => {
      addRows(3);
      useWorktreeSelectionStore.getState().toggleDeletedWorktreeGroupExpanded();
      setPanels([{ id: "t0", worktreeId: "wt-0" }]);
      useWorktreeSelectionStore.getState().pruneDeletedWorktrees(new Set());

      expect(useWorktreeSelectionStore.getState().deletedWorktrees.size).toBe(1);
      expect(useWorktreeSelectionStore.getState().deletedWorktreeGroupExpanded).toBe(false);
    });

    it("does not inherit a stale expansion into the next burst", () => {
      addRows(3);
      useWorktreeSelectionStore.getState().toggleDeletedWorktreeGroupExpanded();
      for (let i = 0; i < 3; i++) {
        useWorktreeSelectionStore.getState().dismissDeletedWorktree(`wt-${i}`);
      }
      addRows(3);

      expect(useWorktreeSelectionStore.getState().deletedWorktreeGroupExpanded).toBe(false);
    });
  });

  describe("createDeletedWorktreeRecord", () => {
    beforeEach(() => {
      recordSidebarWorktreeOrder([]);
    });

    it("names the row after the branch when one is known", () => {
      const record = createDeletedWorktreeRecord("/repo/wt-1", {
        title: "feature/x",
        path: "/repo/wt-1",
      });
      expect(record.title).toBe("feature/x");
      expect(record.path).toBe("/repo/wt-1");
    });

    it("falls back to the folder name for a detached-HEAD worktree", () => {
      const record = createDeletedWorktreeRecord("/repo/wt-1", { path: "/repo/wt-1" });
      expect(record.title).toBe("wt-1");
    });

    it("derives both path and title from the id when nothing else survives", () => {
      // A worktree id IS its path, so a reconstructed row still has a
      // recognisable name after git has forgotten the worktree entirely.
      const record = createDeletedWorktreeRecord("/repo/feature-x");
      expect(record.path).toBe("/repo/feature-x");
      expect(record.title).toBe("feature-x");
    });

    it("reads the last segment of a Windows-style path", () => {
      const record = createDeletedWorktreeRecord("C:\\repo\\feature-x");
      expect(record.title).toBe("feature-x");
    });

    it("still produces a usable title for a path that is nothing but separators", () => {
      // The invariant is that the sidebar always has something to render — the
      // particular wording is not the contract.
      const record = createDeletedWorktreeRecord("///");
      expect(record.title.trim().length).toBeGreaterThan(0);
    });

    it("anchors the row to the neighbour it sat above in the sidebar", () => {
      recordSidebarWorktreeOrder(["wt-a", "wt-b", "wt-c"]);
      expect(createDeletedWorktreeRecord("wt-b").pinnedBeforeWorktreeId).toBe("wt-c");
      expect(createDeletedWorktreeRecord("wt-c").pinnedBeforeWorktreeId).toBeNull();
    });
  });
});
