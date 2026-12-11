// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectPresenceSnapshot, ProjectStatus } from "@shared/types";

/**
 * `status` is widened to the full union so a describe can pin a fixture to any
 * lifecycle state — inferring it from the default fixture would freeze the
 * shared array at that one literal.
 */
type ProjectFixture = {
  id: string;
  name: string;
  path: string;
  emoji: string;
  lastOpened: number;
  status: ProjectStatus;
  color?: string;
  frecencyScore?: number;
  pinned?: boolean;
  resumableAgentCount?: number;
};

const {
  getBulkStatsMock,
  sleepProjectMock,
  setStatsMock,
  useProjectStoreMock,
  useProjectStatsStoreMock,
  notifyMock,
  copyMock,
  projectState,
  projectStatsState,
} = vi.hoisted(() => {
  const getBulkStatsMock = vi.fn();
  const sleepProjectMock = vi.fn();
  const copyMock = vi.fn().mockResolvedValue(true);

  const projectStatsState = {
    stats: {} as Record<
      string,
      {
        activeAgentCount: number;
        waitingAgentCount: number;
        blockedAgentCount?: number;
        oldestWaitingSince?: number;
        completedAgentCount?: number;
        unacknowledgedCompletedAgentCount?: number;
        oldestUnacknowledgedCompletionAt?: number;
        latestUnacknowledgedCompletionAt?: number;
        latestCompletionAt?: number;
        latestWorkingSince?: number;
        snoozedAgentCount?: number;
        nextSnoozeWakeAt?: number;
        assistantState?: "idle" | "working" | "waiting" | "directing" | "completed" | "exited";
        assistantWaitingReason?: "prompt" | "question" | "approval" | "error";
        assistantStateSince?: number;
        processCount: number;
      }
    >,
    // Bumped by a spec to model a push landing; the real listener bumps it on
    // every push, equal or not.
    pushCount: 0,
  };

  const setStatsMock = vi.fn((stats: typeof projectStatsState.stats) => {
    projectStatsState.stats = stats;
  });

  // Browse lists every registered project in both modes; "background" is just
  // the realistic status for a fixture that isn't the current project.
  const defaultProjects: ProjectFixture[] = [
    {
      id: "project-1",
      name: "Project One",
      path: "/repo/one",
      emoji: "🌲",
      color: "#00aa00",
      lastOpened: 123,
      frecencyScore: 3.0,
      status: "background",
    },
  ];

  const projectState = {
    projects: defaultProjects,
    currentProject: null as { id: string } | null,
    switchProject: vi.fn().mockResolvedValue(undefined),
    reopenProject: vi.fn().mockResolvedValue(undefined),
    loadProjects: vi.fn().mockResolvedValue(undefined),
    addProject: vi.fn().mockResolvedValue(undefined),
    closeProject: vi.fn().mockResolvedValue({ processesKilled: 0 }),
    closeActiveProject: vi.fn().mockResolvedValue({ processesKilled: 0 }),
    sleepProject: sleepProjectMock,
    removeProject: vi.fn().mockResolvedValue(undefined),
    locateProject: vi.fn().mockResolvedValue(undefined),
  };

  const useProjectStoreMock = Object.assign(
    vi.fn((selector: (state: typeof projectState) => unknown) => selector(projectState)),
    { getState: () => projectState }
  );
  // Reactive like the real zustand store it stands in for. A plain selector
  // stub only ever reflects what was seeded before the first render, so any
  // spec covering the open-time bulk seed would depend on some unrelated store
  // happening to re-render the hook afterwards.
  const statsListeners = new Set<() => void>();
  const useProjectStatsStoreMock = Object.assign(
    vi.fn((selector: (state: typeof projectStatsState) => unknown) => selector(projectStatsState)),
    {
      getState: () => ({
        stats: projectStatsState.stats,
        pushCount: projectStatsState.pushCount,
        setStats: (stats: typeof projectStatsState.stats) => {
          setStatsMock(stats);
          for (const listener of statsListeners) listener();
        },
      }),
      subscribe: (listener: () => void) => {
        statsListeners.add(listener);
        return () => statsListeners.delete(listener);
      },
    }
  );
  const notifyMock = vi.fn().mockReturnValue("");

  return {
    getBulkStatsMock,
    sleepProjectMock,
    setStatsMock,
    useProjectStoreMock,
    useProjectStatsStoreMock,
    notifyMock,
    copyMock,
    projectState,
    projectStatsState,
  };
});

const { getPresenceSnapshotMock, presenceListeners } = vi.hoisted(() => ({
  getPresenceSnapshotMock: vi.fn<() => Promise<ProjectPresenceSnapshot>>(() =>
    Promise.resolve({ thisWindow: [], otherWindows: [] })
  ),
  presenceListeners: new Set<() => void>(),
}));

vi.mock("@/clients", () => ({
  projectClient: {
    getBulkStats: getBulkStatsMock,
  },
  projectPresenceClient: {
    getSnapshot: getPresenceSnapshotMock,
    onChanged: (callback: () => void) => {
      presenceListeners.add(callback);
      return () => {
        presenceListeners.delete(callback);
      };
    },
  },
}));

// The groups store is real; only its IPC is stood in for. `list()` answers
// with whatever the current case seeded, so the store's one-time pull on
// first mount can never clobber a case's groups with an empty list.
const { groupsState } = vi.hoisted(() => ({
  groupsState: { groups: [] as import("@shared/types/project").ProjectGroup[] },
}));
vi.mock("@/clients/projectGroupsClient", () => ({
  projectGroupsClient: {
    list: () => Promise.resolve(groupsState.groups),
    onUpdate: () => () => {},
  },
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: useProjectStoreMock,
}));

vi.mock("@/store/projectStatsStore", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useProjectStatsStore: Object.assign(
      (selector: (state: typeof projectStatsState) => unknown) => {
        useSyncExternalStore(useProjectStatsStoreMock.subscribe, () => projectStatsState.stats);
        return useProjectStatsStoreMock(selector);
      },
      { getState: useProjectStatsStoreMock.getState }
    ),
  };
});

vi.mock("@/lib/notify", () => ({
  notify: notifyMock,
}));

vi.mock("@/hooks/useCopyWithFeedback", () => ({
  useCopyWithFeedback: () => ({ copied: false, copy: copyMock }),
}));

import { actionService } from "@/services/ActionService";
import { useProjectSleepConfirmStore } from "@/store/projectSleepConfirmStore";
import { useProjectSleepWaitStore } from "@/store/projectSleepWaitStore";
import { usePaletteStore } from "@/store/paletteStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { usePreferencesStore } from "@/store/preferencesStore";
import { useProjectGroupsStore } from "@/store/projectGroupsStore";
import {
  DEFAULT_OTHER_PROJECTS_SORT_MODE,
  OTHER_PROJECTS_SORT_MODES,
  type OtherProjectsSortMode,
} from "@/lib/projectSort";
import { useProjectSwitcherPalette, PROJECT_SECTION_ORDER } from "../useProjectSwitcherPalette";
import type { ProjectSwitcherProjectRow, ProjectSwitcherRow } from "../useProjectSwitcherPalette";

/**
 * Narrows a result row to a project, throwing if it isn't one.
 *
 * Search mixes scratches into `results` (#11466), so the project-only fields
 * these specs read are no longer unconditionally present. Throwing rather than
 * asserting keeps the failure honest: a spec that expected a project and got a
 * scratch has found a real defect, not a typing inconvenience.
 */
function asProject(row: ProjectSwitcherRow | undefined): ProjectSwitcherProjectRow {
  if (row?.kind !== "project") {
    throw new Error(`expected a project row, got ${row?.kind ?? "nothing"}`);
  }
  return row;
}

function setOtherSortMode(mode: OtherProjectsSortMode): void {
  usePreferencesStore.getState().setProjectSwitcherOtherSortMode(mode);
}

function collapseBand(key: string): void {
  usePreferencesStore.getState().setProjectSwitcherBandCollapsed(key, true);
}

beforeEach(() => {
  projectStatsState.pushCount = 0;
});

const emptyBulkStats = (projectIds: string[]) => {
  const result: Record<
    string,
    {
      processCount: number;
      terminalCount: number;
      estimatedMemoryMB: number;
      terminalTypes: Record<string, number>;
      processIds: number[];
      activeAgentCount: number;
      waitingAgentCount: number;
      blockedAgentCount: number;
      oldestWaitingSince?: number;
      completedAgentCount: number;
      unacknowledgedCompletedAgentCount: number;
      oldestUnacknowledgedCompletionAt?: number;
      latestUnacknowledgedCompletionAt?: number;
      latestCompletionAt?: number;
      latestWorkingSince?: number;
    }
  > = {};
  for (const id of projectIds) {
    result[id] = {
      processCount: 0,
      terminalCount: 0,
      estimatedMemoryMB: 0,
      terminalTypes: {},
      processIds: [],
      activeAgentCount: 0,
      waitingAgentCount: 0,
      blockedAgentCount: 0,
      completedAgentCount: 0,
      unacknowledgedCompletedAgentCount: 0,
    };
  }
  return result;
};

type BulkStatsFixture = ReturnType<typeof emptyBulkStats>;

/**
 * Main's default answer: zeros for `zeroFilled`, and agreement with every
 * entry the store already holds. Bulk replaces an entry it disagrees with, so
 * a spec that seeds the store to stand for pushed counts needs main to report
 * the same counts.
 */
const agreeingBulkStats = (projectIds: string[], zeroFilled: string[]): BulkStatsFixture => {
  const result = emptyBulkStats(zeroFilled);
  for (const id of projectIds) {
    const stored = projectStatsState.stats[id];
    if (stored === undefined) continue;
    result[id] = {
      terminalCount: stored.processCount,
      estimatedMemoryMB: 0,
      terminalTypes: {},
      processIds: [],
      ...stored,
    } as BulkStatsFixture[string];
  }
  return result;
};

const answerBulkStatsLikeTheStore = ({ zeroFillRequested = false } = {}) =>
  getBulkStatsMock.mockImplementation((ids: string[]) =>
    Promise.resolve(agreeingBulkStats(ids, zeroFillRequested ? ids : ["project-1"]))
  );

describe("useProjectSwitcherPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projectState.currentProject = null;
    projectStatsState.stats = {};
    answerBulkStatsLikeTheStore();
    sleepProjectMock.mockResolvedValue({
      terminalsKilled: 0,
      rendererViewsEvicted: 0,
      workspaceEvicted: false,
    });
    setStatsMock.mockImplementation((stats: typeof projectStatsState.stats) => {
      projectStatsState.stats = stats;
    });
    usePaletteStore.setState({ activePaletteId: null });
    // Persisted and app-global (#11943) — a fold set by one case is otherwise
    // still in force for every case after it.
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: {} });
    groupsState.groups = [];
    useProjectGroupsStore.setState({ groups: [], dialog: null });
  });

  // The header's "is it safe to look away?" total, tested against raw projects
  // plus pushed stats rather than through the palette — a component fixture
  // that injected already-summed totals would go on passing while this
  // aggregation drifted.
  describe("fleetLiveness", () => {
    const fixture = (id: string, extra: Partial<ProjectFixture> = {}): ProjectFixture => ({
      id,
      name: id,
      path: `/repo/${id}`,
      emoji: "🌲",
      lastOpened: 100,
      frecencyScore: 3.0,
      status: "background",
      ...extra,
    });

    const originalProjects = projectState.projects;
    afterEach(() => {
      projectState.projects = originalProjects;
    });

    it("sums the running agents across projects and leaves the rest out", async () => {
      // Distinct sentinels rather than repeated values: a memo that read one
      // project and multiplied, or that summed the wrong field, would still
      // land on the right total with uniform fixtures.
      projectState.projects = [fixture("project-1"), fixture("project-2")];
      projectStatsState.stats = {
        "project-1": { activeAgentCount: 3, waitingAgentCount: 7, processCount: 9 },
        "project-2": { activeAgentCount: 4, waitingAgentCount: 0, processCount: 0 },
      };

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await waitFor(() => {
        expect(result.current.fleetLiveness.runningAgentCount).toBe(7);
      });
      // Neither the waits nor the process counts are executing agents, so a
      // total that picked either up would be answering a different question.
      expect(result.current.fleetLiveness.runningAgentCount).not.toBe(14);
      expect(result.current.fleetLiveness.workingAssistantCount).toBe(0);
    });

    it("counts working assistants as their own tally, never as agents", () => {
      projectState.projects = [fixture("project-1"), fixture("project-2")];
      projectStatsState.stats = {
        "project-1": {
          activeAgentCount: 2,
          waitingAgentCount: 0,
          processCount: 0,
          assistantState: "working",
        },
        // `directing` is the assistant's other executing state — the classifier
        // treats both as working, so the tally has to as well.
        "project-2": {
          activeAgentCount: 0,
          waitingAgentCount: 0,
          processCount: 0,
          assistantState: "directing",
        },
      };

      const { result } = renderHook(() => useProjectSwitcherPalette());

      expect(result.current.fleetLiveness.runningAgentCount).toBe(2);
      expect(result.current.fleetLiveness.workingAssistantCount).toBe(2);
    });

    it("ignores an assistant that is merely parked at its prompt", () => {
      projectState.projects = [fixture("project-1")];
      projectStatsState.stats = {
        "project-1": {
          activeAgentCount: 0,
          waitingAgentCount: 0,
          processCount: 0,
          assistantState: "waiting",
        },
      };

      const { result } = renderHook(() => useProjectSwitcherPalette());

      // Resting, not executing — a fleet that is only waiting IS safe to look
      // away from, which is the whole question the summary answers.
      expect(result.current.fleetLiveness.workingAssistantCount).toBe(0);
    });

    it("does not shrink when a query filters the visible rows", async () => {
      projectState.projects = [
        fixture("project-1", { name: "Alpha" }),
        fixture("project-2", { name: "Beta" }),
      ];
      projectStatsState.stats = {
        "project-1": { activeAgentCount: 3, waitingAgentCount: 0, processCount: 0 },
        "project-2": { activeAgentCount: 5, waitingAgentCount: 0, processCount: 0 },
      };

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open();
      });
      act(() => {
        result.current.setQuery("Alpha");
      });

      // Derived from the unfiltered rows on purpose: searching for one project
      // must not report the fleet as quieter than it is.
      await waitFor(() => {
        expect(result.current.fleetLiveness.runningAgentCount).toBe(8);
      });
    });
  });

  it("does not leak unhandled rejections when project loading fails", async () => {
    projectState.loadProjects.mockRejectedValueOnce(new Error("load failed"));
    answerBulkStatsLikeTheStore();

    const { result } = renderHook(() => useProjectSwitcherPalette());

    act(() => {
      result.current.open();
    });

    await waitFor(() => {
      expect(result.current.isOpen).toBe(true);
      expect(result.current.results).toHaveLength(1);
    });
  });

  it("populates agent counts from push-based stats store", async () => {
    projectStatsState.stats = {
      "project-1": {
        processCount: 3,
        activeAgentCount: 1,
        waitingAgentCount: 1,
      },
    };

    const { result } = renderHook(() => useProjectSwitcherPalette());

    act(() => {
      result.current.open();
    });

    await waitFor(() => {
      expect(result.current.results).toHaveLength(1);
      expect(asProject(result.current.results[0]).activeAgentCount).toBe(1);
      expect(asProject(result.current.results[0]).waitingAgentCount).toBe(1);
      expect(asProject(result.current.results[0]).processCount).toBe(3);
    });
  });

  describe("default selection index", () => {
    const multipleProjects = [
      {
        id: "project-1",
        name: "Current Project",
        path: "/repo/current",
        emoji: "🌲",
        color: "#00aa00",
        lastOpened: 300,
        frecencyScore: 10.0,
        status: "active" as const,
      },
      {
        id: "project-2",
        name: "Previous Project",
        path: "/repo/previous",
        emoji: "🌿",
        color: "#00bb00",
        lastOpened: 200,
        frecencyScore: 7.0,
        status: "background" as const,
      },
      {
        id: "project-3",
        name: "Old Project",
        path: "/repo/old",
        emoji: "🌴",
        color: "#00cc00",
        lastOpened: 100,
        frecencyScore: 3.0,
        status: "background" as const,
      },
    ];

    it("defaults to index 0 when no projects exist", async () => {
      projectState.projects = [];
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue({});

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(0);
      });

      expect(result.current.selectedIndex).toBe(0);
    });

    /**
     * The state the renderer actually holds on the first palette open from a
     * scratch: the scratch switch cleared `currentProject` but never demoted or
     * broadcast the row it left, so the pre-scratch project is still "active"
     * with no process of its own. Main repairs that to "background" on its next
     * read — which lands only after the palette's async reload (#11085).
     */
    function scratchWorkspaceProjects() {
      // Supplied out of MRU order so assertions prove the computed sort, not the
      // fixture's array position.
      return [
        { ...multipleProjects[2]!, status: "background" as const },
        { ...multipleProjects[0]!, status: "active" as const },
        { ...multipleProjects[1]!, status: "background" as const },
      ];
    }

    it("keeps the pre-scratch project browsable and preselected on the first open", async () => {
      const scratchProjects = scratchWorkspaceProjects();
      projectState.projects = scratchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(multipleProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const freshest = [...scratchProjects].sort((a, b) => b.lastOpened - a.lastOpened)[0]!;
      expect(result.current.results.some((project) => project.isActive)).toBe(false);
      // The stale-"active" row must survive the modal-browse scope filter, not
      // get dropped for being neither active nor background.
      expect(result.current.results.map((project) => project.id)).toContain(freshest.id);
      expect(result.current.results[result.current.selectedIndex]?.id).toBe(freshest.id);
    });

    it("preselects the pre-scratch project in dropdown mode too", async () => {
      const scratchProjects = scratchWorkspaceProjects();
      projectState.projects = scratchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(multipleProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open("dropdown");
      });

      await waitFor(() => {
        expect(result.current.isOpen).toBe(true);
      });

      const freshest = [...scratchProjects].sort((a, b) => b.lastOpened - a.lastOpened)[0]!;
      expect(result.current.results[result.current.selectedIndex]?.id).toBe(freshest.id);
    });

    it("preselects the freshest switchable project when the active one isn't the MRU head", async () => {
      // Reachable when the active project's `lastOpened` write was suppressed or
      // another window bumped a different project. The preselect must be the MRU
      // switch target — the freshest row that isn't the one we're already in —
      // never the active row itself, which Enter would no-op on.
      projectState.projects = [
        { ...multipleProjects[1]!, lastOpened: 300, status: "background" as const },
        { ...multipleProjects[0]!, lastOpened: 100, status: "active" as const },
        { ...multipleProjects[2]!, lastOpened: 50, status: "background" as const },
      ];
      projectState.currentProject = { id: multipleProjects[0]!.id };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(multipleProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const selected = result.current.results[result.current.selectedIndex];
      expect(selected?.isActive).toBe(false);
      expect(selected?.id).toBe(multipleProjects[1]!.id);
    });

    it("orders browse by frecency, not raw lastOpened", async () => {
      const projectsWithMismatchedScores = [
        {
          id: "project-a",
          name: "High Frecency",
          path: "/repo/a",
          emoji: "🌲",
          color: "#00aa00",
          lastOpened: 100,
          frecencyScore: 50.0,
          status: "background" as const,
        },
        {
          id: "project-b",
          name: "Low Frecency",
          path: "/repo/b",
          emoji: "🌿",
          color: "#00bb00",
          lastOpened: 300,
          frecencyScore: 1.0,
          status: "background" as const,
        },
      ];

      projectState.projects = projectsWithMismatchedScores;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(
        emptyBulkStats(projectsWithMismatchedScores.map((p) => p.id))
      );

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });

      // project-a was opened longer ago but is used far more often. Browse
      // reflects durable use, so a project touched once yesterday no longer
      // outranks the one worked in every day.
      expect(result.current.results[0]!.id).toBe("project-a");
      expect(result.current.results[1]!.id).toBe("project-b");
    });
  });

  describe("active project close", () => {
    const activeProject = {
      id: "project-1",
      name: "Active Project",
      path: "/repo/active",
      emoji: "🌲",
      color: "#00aa00",
      lastOpened: 300,
      frecencyScore: 8.0,
      status: "active" as const,
    };
    const inactiveProject = {
      id: "project-2",
      name: "Inactive Project",
      path: "/repo/inactive",
      emoji: "🌿",
      color: "#00bb00",
      lastOpened: 200,
      frecencyScore: 5.0,
      status: "background" as const,
    };

    beforeEach(() => {
      projectState.projects = [activeProject, inactiveProject];
      projectState.currentProject = { id: "project-1" };
      getBulkStatsMock.mockResolvedValue({
        "project-1": {
          processCount: 2,
          terminalCount: 2,
          estimatedMemoryMB: 100,
          terminalTypes: {},
          processIds: [],
          activeAgentCount: 0,
          waitingAgentCount: 0,
        },
        "project-2": {
          processCount: 0,
          terminalCount: 0,
          estimatedMemoryMB: 0,
          terminalTypes: {},
          processIds: [],
          activeAgentCount: 0,
          waitingAgentCount: 0,
        },
      });
    });

    it("confirm calls closeActiveProject for active project, not removeProject", async () => {
      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });

      await act(async () => {
        result.current.removeProject("project-1");
      });

      expect(result.current.removeConfirmProject?.id).toBe("project-1");

      await act(async () => {
        await result.current.confirmRemoveProject();
      });

      expect(projectState.closeActiveProject).toHaveBeenCalledWith("project-1");
      expect(projectState.removeProject).not.toHaveBeenCalled();
      expect(result.current.removeConfirmProject).toBeNull();
    });

    // The confirm renders in the view's modal layer above where the switcher
    // opens, so a switcher opened under it would take focus and Escape from the
    // dialog on screen (#16919).
    it("won't open under a Close confirm it raised, and opens once it is answered", async () => {
      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        result.current.removeProject("project-1");
      });
      expect(result.current.removeConfirmProject?.id).toBe("project-1");

      act(() => {
        result.current.toggle();
      });
      act(() => {
        result.current.open("dropdown");
      });
      expect(result.current.isOpen).toBe(false);
      expect(usePaletteStore.getState().activePaletteId).toBeNull();

      act(() => {
        result.current.setRemoveConfirmProject(null);
      });
      act(() => {
        result.current.toggle();
      });
      expect(result.current.isOpen).toBe(true);
      expect(usePaletteStore.getState().activePaletteId).toBe("project-switcher");
    });

    it("stop confirmation closes the active project so the renderer leaves project view", async () => {
      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        await result.current.stopProject("project-1");
      });

      expect(result.current.stopConfirmProjectId).toBe("project-1");

      await act(async () => {
        await result.current.confirmStopProject();
      });

      expect(projectState.closeActiveProject).toHaveBeenCalledWith("project-1");
      expect(projectState.closeProject).not.toHaveBeenCalled();
      expect(result.current.stopConfirmProjectId).toBeNull();
    });

    it("stop confirmation uses closeProject for a non-active project", async () => {
      projectState.currentProject = null;

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        await result.current.stopProject("project-1");
      });

      expect(result.current.stopConfirmProjectId).toBe("project-1");

      await act(async () => {
        await result.current.confirmStopProject();
      });

      expect(projectState.closeProject).toHaveBeenCalledWith("project-1", { killTerminals: true });
      expect(projectState.closeActiveProject).not.toHaveBeenCalled();
      expect(result.current.stopConfirmProjectId).toBeNull();
    });

    it("stop confirmation re-evaluates isActive at confirm time, not at stopProject time", async () => {
      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        await result.current.stopProject("project-1");
      });

      projectState.currentProject = null;

      await act(async () => {
        await result.current.confirmStopProject();
      });

      expect(projectState.closeProject).toHaveBeenCalledWith("project-1", { killTerminals: true });
      expect(projectState.closeActiveProject).not.toHaveBeenCalled();
    });

    it("confirm calls removeProject for non-active project, not closeActiveProject", async () => {
      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });

      await act(async () => {
        result.current.removeProject("project-2");
      });

      expect(result.current.removeConfirmProject?.id).toBe("project-2");

      await act(async () => {
        await result.current.confirmRemoveProject();
      });

      expect(projectState.removeProject).toHaveBeenCalledWith("project-2");
      expect(projectState.closeActiveProject).not.toHaveBeenCalled();
      expect(result.current.removeConfirmProject).toBeNull();
    });

    it("shows error notification when closeActiveProject fails", async () => {
      notifyMock.mockClear();
      projectState.closeActiveProject.mockRejectedValueOnce(new Error("close failed"));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });

      await act(async () => {
        result.current.removeProject("project-1");
      });

      await act(async () => {
        await result.current.confirmRemoveProject();
      });

      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Couldn't close project",
        })
      );
    });
  });

  describe("sleep", () => {
    beforeEach(() => {
      // Pin a single, non-active project so ordering with describes that mutate
      // the shared projects array can't change result counts.
      projectState.projects = [
        {
          id: "project-1",
          name: "Project One",
          path: "/repo/one",
          emoji: "🌲",
          color: "#00aa00",
          lastOpened: 123,
          frecencyScore: 3.0,
          status: "background" as const,
        },
      ];
      projectState.currentProject = null;
    });

    const bulkStats = (
      counts: { processCount?: number; activeAgentCount?: number; waitingAgentCount?: number } = {}
    ) => ({
      "project-1": {
        processCount: counts.processCount ?? 0,
        terminalCount: counts.processCount ?? 0,
        estimatedMemoryMB: 0,
        terminalTypes: {},
        processIds: [],
        activeAgentCount: counts.activeAgentCount ?? 0,
        waitingAgentCount: counts.waitingAgentCount ?? 0,
      },
    });

    async function openPalette() {
      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(1);
      });
      return result;
    }

    // The switcher hands Sleep to `project.sleep`, whose app-level dialog
    // decides when to confirm and offers the wait for agents (#17882).
    it("closes the picker and hands the sleep to project.sleep", async () => {
      const dispatch = vi
        .spyOn(actionService, "dispatch")
        .mockResolvedValue({ ok: true, result: { slept: true } });
      getBulkStatsMock.mockResolvedValue(bulkStats({ processCount: 2, activeAgentCount: 1 }));

      const result = await openPalette();
      await act(async () => {
        await result.current.sleepProject("project-1");
      });

      expect(result.current.isOpen).toBe(false);
      expect(dispatch).toHaveBeenCalledWith(
        "project.sleep",
        { projectId: "project-1" },
        { source: "user" }
      );
      expect(sleepProjectMock).not.toHaveBeenCalled();
      dispatch.mockRestore();
    });

    it("routes a failed sleep to an error toast whose Try again dispatches again", async () => {
      notifyMock.mockClear();
      const dispatch = vi.spyOn(actionService, "dispatch").mockResolvedValue({
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "sleep failed" },
      });
      getBulkStatsMock.mockResolvedValue(bulkStats({ processCount: 1 }));

      const result = await openPalette();
      await act(async () => {
        await result.current.sleepProject("project-1");
      });

      const errorCall = notifyMock.mock.calls.find(
        ([arg]) => (arg as { title?: string })?.title === "Couldn't sleep project"
      );
      expect(errorCall).toBeDefined();
      expect((errorCall![0] as { message?: string }).message).toBe("sleep failed");
      const retry = (
        errorCall![0] as { actions?: Array<{ label: string; onClick: () => Promise<void> }> }
      ).actions?.find((action) => action.label === "Try again");
      expect(retry).toBeDefined();

      dispatch.mockResolvedValue({ ok: true, result: { slept: true } });
      await act(async () => {
        await retry!.onClick();
      });
      expect(dispatch).toHaveBeenCalledTimes(2);
      dispatch.mockRestore();
    });

    it("won't open over the app-level Sleep dialog or a Sleep waiting on agents", async () => {
      const { result } = renderHook(() => useProjectSwitcherPalette());
      let answer!: Promise<boolean>;
      act(() => {
        answer = useProjectSleepConfirmStore.getState().requestConfirmation({
          kind: "project",
          projects: [],
        });
      });
      act(() => {
        result.current.toggle();
      });
      expect(result.current.isOpen).toBe(false);
      act(() => {
        useProjectSleepConfirmStore.getState().resolveConfirmation(false);
      });
      await answer;

      act(() => {
        useProjectSleepWaitStore
          .getState()
          .setRun({ id: 1, phase: "waiting", projects: [], pauseNote: false });
      });
      act(() => {
        result.current.open();
      });
      expect(result.current.isOpen).toBe(false);
      act(() => {
        useProjectSleepWaitStore.getState().setRun(null);
      });
      act(() => {
        result.current.open();
      });
      expect(result.current.isOpen).toBe(true);
    });

    it("does nothing for a project no longer in the list", async () => {
      const dispatch = vi.spyOn(actionService, "dispatch");
      getBulkStatsMock.mockResolvedValue(bulkStats());

      const result = await openPalette();
      await act(async () => {
        await result.current.sleepProject("gone");
      });

      expect(dispatch).not.toHaveBeenCalled();
      expect(result.current.isOpen).toBe(true);
      dispatch.mockRestore();
    });
  });

  describe("activeProject decoupling — issue #8174", () => {
    function makeProject(i: number) {
      return {
        id: `project-${i}`,
        name: `Project ${i}`,
        path: `/repo/p${i}`,
        emoji: "🌲",
        color: "#00aa00",
        lastOpened: 1000 - i,
        frecencyScore: 1.0,
        status: "background" as const,
      };
    }

    it("exposes the active project as a SearchableProject with enriched stats + pin state", async () => {
      const projects = [{ ...makeProject(1), pinned: true }, makeProject(2)];
      projectState.projects = projects;
      projectState.currentProject = { id: "project-1" };
      projectStatsState.stats = {
        "project-1": { processCount: 3, activeAgentCount: 1, waitingAgentCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["project-1", "project-2"]));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await waitFor(() => {
        expect(result.current.activeProject).not.toBeNull();
      });

      expect(result.current.activeProject?.id).toBe("project-1");
      expect(result.current.activeProject?.isActive).toBe(true);
      // Conditional context-menu items on the toolbar pill depend on these
      // enriched fields, so assert them explicitly rather than relying on id
      // equality to imply they're populated.
      expect(result.current.activeProject?.isPinned).toBe(true);
      expect(result.current.activeProject?.processCount).toBe(3);
      expect(result.current.activeProject?.path).toBe("/repo/p1");
    });

    it("renders every project and floats the active one to the top", async () => {
      // The stalest project by lastOpened used to be unreachable in browse once
      // the list exceeded fifteen. Being the active project is now what decides
      // its position, and nothing decides its absence.
      const projects = Array.from({ length: 20 }, (_, i) => makeProject(i + 1));
      projects[19] = { ...projects[19]!, lastOpened: 0 };
      projectState.projects = projects;
      projectState.currentProject = { id: "project-20" };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await waitFor(() => {
        expect(result.current.activeProject?.id).toBe("project-20");
      });

      expect(result.current.results).toHaveLength(20);
      expect(result.current.results[0]!.id).toBe("project-20");
      expect(result.current.activeProject?.isActive).toBe(true);
      expect(result.current.activeProject?.path).toBe("/repo/p20");
      expect(result.current.activeProject?.processCount).toBe(0);
    });

    it("keeps activeProject populated even when the current query filters out the active project", async () => {
      const projects = [
        { ...makeProject(1), name: "alpha-service" },
        { ...makeProject(2), name: "beta-app" },
      ];
      projectState.projects = projects;
      projectState.currentProject = { id: "project-1" };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["project-1", "project-2"]));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await waitFor(() => {
        expect(result.current.activeProject?.id).toBe("project-1");
      });

      act(() => {
        result.current.setQuery("beta");
      });

      // The active project is filtered out by the query, but activeProject still resolves.
      const idsInResults = result.current.results.map((p) => p.id);
      expect(idsInResults).not.toContain("project-1");
      expect(result.current.activeProject?.id).toBe("project-1");
    });

    it("returns null when no project is currently active", async () => {
      projectState.projects = [makeProject(1)];
      projectState.currentProject = null;
      answerBulkStatsLikeTheStore();

      const { result } = renderHook(() => useProjectSwitcherPalette());

      // Wait for searchableProjects to populate so the activeProject memo has
      // genuinely run with a non-empty list, otherwise the `null` assertion
      // could resolve trivially before any project data is present.
      await waitFor(() => {
        expect(result.current.results).toHaveLength(1);
      });

      expect(result.current.activeProject).toBeNull();
    });
  });

  describe("search behavior", () => {
    const searchProjects = [
      {
        id: "project-1",
        name: "daintree-app",
        path: "/repos/daintree-app",
        emoji: "🌲",
        color: "#00aa00",
        lastOpened: 300,
        frecencyScore: 10.0,
        status: "background" as const,
      },
      {
        id: "project-2",
        name: "other-service",
        path: "/repos/other-service",
        emoji: "🌿",
        color: "#00bb00",
        lastOpened: 200,
        frecencyScore: 7.0,
        status: "background" as const,
      },
      {
        id: "project-3",
        name: "my-daintree-tools",
        path: "/repos/my-daintree-tools",
        emoji: "🌴",
        color: "#00cc00",
        lastOpened: 100,
        frecencyScore: 3.0,
        status: "background" as const,
      },
    ];

    it("filters results synchronously with zero debounce", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      act(() => {
        result.current.setQuery("daintree");
      });

      // Results should be available immediately — no waitFor needed
      expect(result.current.results.length).toBeGreaterThanOrEqual(2);
      expect(result.current.results[0]!.name).toContain("daintree");
    });

    it("returns empty results for non-matching query", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      act(() => {
        result.current.setQuery("zzzzz");
      });

      expect(result.current.results).toHaveLength(0);
    });

    it("restores browse results when query is cleared", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      act(() => {
        result.current.setQuery("daintree");
      });
      expect(result.current.results.length).toBeLessThan(3);

      act(() => {
        result.current.setQuery("");
      });
      expect(result.current.results).toHaveLength(3);
    });

    // The action palette's "Enter to search projects" hands its typed text
    // over rather than making the user type it again (#16631).
    it("opens on a handed-over query, ranked for it from the first render, on the top match", async () => {
      // Browse leads with `legacy-api` (frecency); the query ranks `api-server`
      // above it, so a browse preselect left standing would be visible here.
      const handOffProjects = [
        { ...searchProjects[0]!, id: "legacy", name: "legacy-api", path: "/work/legacy-api" },
        { ...searchProjects[1]!, id: "server", name: "api-server", path: "/work/api-server" },
        { ...searchProjects[2]!, id: "web", name: "web", path: "/work/web" },
      ];
      projectState.projects = handOffProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(handOffProjects.map((p) => p.id)));

      const renders: ReturnType<typeof useProjectSwitcherPalette>[] = [];
      const { result } = renderHook(() => {
        const palette = useProjectSwitcherPalette();
        renders.push(palette);
        return palette;
      });
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(handOffProjects.length);
      });
      expect(result.current.results[result.current.selectedIndex]?.id).toBe("legacy");

      act(() => {
        result.current.close();
      });
      renders.length = 0;
      act(() => {
        result.current.open("modal", { query: "work/api" });
      });

      expect(usePaletteStore.getState().activePaletteId).toBe("project-switcher");
      expect(result.current.isOpen).toBe(true);
      expect(result.current.query).toBe("work/api");
      // Every render, not just the settled one: the first commit of the opening
      // is what an immediate Enter acts on.
      const seeded = renders.filter((palette) => palette.query === "work/api");
      expect(seeded.length).toBeGreaterThan(0);
      for (const palette of seeded) {
        expect(palette.results.map((row) => row.id)).toEqual(["server", "legacy"]);
        expect(palette.results[palette.selectedIndex]?.id).toBe("server");
      }
    });

    it("treats a whitespace-only handed-over query as browse", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open("modal", { query: "   " });
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(searchProjects.length);
      });
      expect(result.current.results[result.current.selectedIndex]?.id).toBe("project-1");
    });

    it("never carries a handed-over query into a later opening", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open("modal", { query: "repos/other" });
      });
      act(() => {
        result.current.close();
      });
      act(() => {
        result.current.open();
      });

      expect(result.current.query).toBe("");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(searchProjects.length);
      });
    });

    it("drops a handed-over query when another palette takes the slot", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open("modal", { query: "repos/other" });
      });
      expect(result.current.query).toBe("repos/other");
      // The action palette replaces the store slot directly, so `close()` never
      // runs; its `/` route then reopens through the store, skipping `open()`.
      act(() => {
        usePaletteStore.getState().openPalette("action");
      });
      act(() => {
        usePaletteStore.getState().openPalette("project-switcher");
      });

      expect(result.current.isOpen).toBe(true);
      expect(result.current.query).toBe("");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(searchProjects.length);
      });
    });

    it("shows the modal for a hand-off even after the toolbar dropdown was the last surface", async () => {
      projectState.projects = searchProjects;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(searchProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open("dropdown");
      });
      expect(result.current.mode).toBe("dropdown");
      expect(result.current.isOpen).toBe(true);
      act(() => {
        result.current.close();
      });
      expect(result.current.isOpen).toBe(false);
      act(() => {
        result.current.open("modal", { query: "repos/other" });
      });

      expect(result.current.mode).toBe("modal");
      expect(result.current.isOpen).toBe(true);
      expect(result.current.query).toBe("repos/other");
    });
  });

  describe("search activity freeze — issue #11861", () => {
    const base = (id: string, name: string) => ({
      id,
      name,
      path: `/repo/${id}`,
      emoji: "🌲",
      lastOpened: 100,
      frecencyScore: 3.0,
      status: "closed" as const,
    });
    const pair = () => [base("one", "alpha-one"), base("two", "alpha-two")];
    const QUIET = { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 };
    const WAITING = { activeAgentCount: 0, waitingAgentCount: 2, processCount: 0 };

    it("holds the ranked order against a stats push while the counts keep updating", async () => {
      // Search ranks equally-well-matched names by what they are asking for, and
      // that answer arrives live over IPC. Re-ranking on every push would move a
      // row out from under the pointer between deciding to click and clicking —
      // and would change what Enter commits, since selection is the top row
      // until the user arrows.
      const projects = pair();
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = { two: WAITING };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result, rerender, unmount } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });
      act(() => {
        result.current.setQuery("alpha");
      });
      await waitFor(() => {
        expect(result.current.results.map((r) => r.id)).toEqual(["two", "one"]);
      });

      // The wait moves to the other project mid-read.
      act(() => {
        projectStatsState.stats = { one: WAITING, two: QUIET };
        rerender();
      });

      // The order is the one the user is looking at...
      expect(result.current.results.map((r) => r.id)).toEqual(["two", "one"]);
      // ...while the rows themselves report what is true now, which is what
      // keeps a held row's status line honest about why it is where it is.
      expect(result.current.results.find((r) => r.id === "one")?.waitingAgentCount).toBe(2);
      expect(result.current.results.find((r) => r.id === "two")?.waitingAgentCount).toBe(0);

      // Reopening is what refreshes it — the freeze is per session, not forever.
      act(() => {
        result.current.close();
      });
      act(() => {
        result.current.open("modal");
      });
      act(() => {
        result.current.setQuery("alpha");
      });
      await waitFor(() => {
        expect(result.current.results.map((r) => r.id)).toEqual(["one", "two"]);
      });
      unmount();
    });

    it("regroups a session that opened before any stats arrived, then holds", async () => {
      // A snapshot taken cold reads every row as quiet, which is not an order —
      // it is the absence of one. It has to resolve once, the way browse's band
      // freeze does, rather than locking the session into the guess.
      const projects = pair();
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {};
      const bulk = emptyBulkStats(projects.map((p) => p.id));
      bulk.two!.waitingAgentCount = 2;
      getBulkStatsMock.mockResolvedValue(bulk);

      const { result, rerender, unmount } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(setStatsMock).toHaveBeenCalled();
      });
      act(() => {
        result.current.setQuery("alpha");
      });

      await waitFor(() => {
        expect(result.current.results.map((r) => r.id)).toEqual(["two", "one"]);
      });

      // Resolved once, and now as immovable as a session that opened warm.
      act(() => {
        projectStatsState.stats = { one: WAITING, two: QUIET };
        rerender();
      });
      expect(result.current.results.map((r) => r.id)).toEqual(["two", "one"]);
      unmount();
    });

    it("holds a project that registered after the freeze just as still", async () => {
      // An arrival has no snapshot entry, so it ranks as quiet until it is
      // folded in. What it must never do is track the live counts — that is the
      // one row still moving on every push.
      const projects = pair();
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = { two: WAITING };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result, rerender, unmount } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });
      act(() => {
        result.current.setQuery("alpha");
      });
      await waitFor(() => {
        expect(result.current.results.map((r) => r.id)).toEqual(["two", "one"]);
      });

      // A third project registers, already blocked — the loudest thing in the list.
      act(() => {
        projectState.projects = [...projects, base("three", "alpha-three")];
        projectStatsState.stats = {
          two: WAITING,
          three: {
            activeAgentCount: 0,
            waitingAgentCount: 5,
            blockedAgentCount: 5,
            processCount: 0,
          },
        };
        rerender();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      expect(result.current.results.map((r) => r.id)).toEqual(["three", "two", "one"]);

      // And having taken that one position it stops moving, like everything else.
      act(() => {
        projectStatsState.stats = { one: WAITING, two: QUIET, three: QUIET };
        rerender();
      });
      expect(result.current.results.map((r) => r.id)).toEqual(["three", "two", "one"]);
      unmount();
    });
  });

  describe("toggle for repeated Cmd+Alt+P", () => {
    const threeProjects = [
      {
        id: "project-1",
        name: "Current Project",
        path: "/repo/current",
        emoji: "🌲",
        color: "#00aa00",
        lastOpened: 300,
        frecencyScore: 10.0,
        status: "active" as const,
      },
      {
        id: "project-2",
        name: "Previous Project",
        path: "/repo/previous",
        emoji: "🌿",
        color: "#00bb00",
        lastOpened: 200,
        frecencyScore: 7.0,
        status: "background" as const,
      },
      {
        id: "project-3",
        name: "Old Project",
        path: "/repo/old",
        emoji: "🌴",
        color: "#00cc00",
        lastOpened: 100,
        frecencyScore: 3.0,
        status: "background" as const,
      },
    ];

    it("opens from closed and selects the most recent non-current project", async () => {
      projectState.projects = threeProjects;
      projectState.currentProject = { id: "project-1" };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(threeProjects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      expect(result.current.isOpen).toBe(false);

      await act(async () => {
        result.current.toggle();
      });

      await waitFor(() => {
        expect(result.current.isOpen).toBe(true);
        expect(result.current.results).toHaveLength(3);
        expect(result.current.selectedIndex).toBe(1);
      });
    });

    it("is a no-op with only 1 project", async () => {
      projectState.projects = [threeProjects[0]!];
      projectState.currentProject = { id: "project-1" };
      answerBulkStatsLikeTheStore();

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(1);
      });

      expect(result.current.selectedIndex).toBe(0);

      act(() => {
        result.current.toggle();
      });

      expect(result.current.selectedIndex).toBe(0);
    });

    it("asks the palette to step on a repeat and keeps MRU order for stepping", async () => {
      const projectsWithActiveNotFirst = [
        {
          id: "project-1",
          name: "Old Project",
          path: "/repo/old",
          emoji: "🌴",
          color: "#00cc00",
          lastOpened: 100,
          frecencyScore: 3.0,
          status: "background" as const,
        },
        {
          id: "project-2",
          name: "Current Project",
          path: "/repo/current",
          emoji: "🌲",
          color: "#00aa00",
          lastOpened: 300,
          frecencyScore: 10.0,
          status: "active" as const,
        },
        {
          id: "project-3",
          name: "Recent Project",
          path: "/repo/recent",
          emoji: "🌿",
          color: "#00bb00",
          lastOpened: 200,
          frecencyScore: 7.0,
          status: "background" as const,
        },
      ];

      projectState.projects = projectsWithActiveNotFirst;
      projectState.currentProject = { id: "project-2" };
      getBulkStatsMock.mockResolvedValue(
        emptyBulkStats(projectsWithActiveNotFirst.map((p) => p.id))
      );

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      // MRU order: active (project-2, lastOpened:300) first, then by lastOpened
      expect(result.current.results[0]!.id).toBe("project-2");
      expect(result.current.results[0]!.isActive).toBe(true);
      expect(result.current.results[1]!.id).toBe("project-3");
      expect(result.current.results[2]!.id).toBe("project-1");
      expect(result.current.selectedIndex).toBe(1);

      // The palette's cursor walks the stops this hook doesn't select among
      // (folded headers, scratches, other hosts), so a repeated shortcut only
      // asks the palette to step; the hook's own selection stays put.
      const before = result.current.cycleRequest;
      await act(async () => {
        result.current.toggle();
      });
      expect(result.current.isOpen).toBe(true);
      expect(result.current.cycleRequest).toBe(before + 1);
      expect(result.current.selectedIndex).toBe(1);

      await act(async () => {
        result.current.toggle();
      });
      expect(result.current.cycleRequest).toBe(before + 2);
      expect(result.current.selectedIndex).toBe(1);

      // Stepping still walks the MRU order and wraps: 1 → 2 → 0 → 1
      await act(async () => {
        result.current.selectNext();
      });
      expect(result.current.selectedIndex).toBe(2);

      await act(async () => {
        result.current.selectNext();
      });
      expect(result.current.selectedIndex).toBe(0);

      await act(async () => {
        result.current.selectNext();
      });
      expect(result.current.selectedIndex).toBe(1);
    });
  });

  describe("copyPath", () => {
    it("writes the path to the clipboard and announces it without a toast on success", async () => {
      copyMock.mockResolvedValueOnce(true);
      useAnnouncerStore.setState({ polite: null, assertive: null });

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        result.current.copyPath("/repo/one");
      });

      expect(copyMock).toHaveBeenCalledWith("/repo/one");
      expect(useAnnouncerStore.getState().polite?.msg).toBe("Path copied");
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("raises an error toast with a Retry that re-runs the copy when the write fails", async () => {
      copyMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      const { result } = renderHook(() => useProjectSwitcherPalette());

      await act(async () => {
        result.current.copyPath("/repo/one");
      });

      expect(copyMock).toHaveBeenCalledTimes(1);
      expect(notifyMock).toHaveBeenCalledTimes(1);
      const failure = notifyMock.mock.calls[0]![0] as {
        type: string;
        title: string;
        action: { label: string; onClick: () => void };
      };
      expect(failure.type).toBe("error");
      expect(failure.title).toBe("Couldn't copy path");
      expect(failure.action.label).toBe("Retry");
      useAnnouncerStore.setState({ polite: null, assertive: null });

      await act(async () => {
        failure.action.onClick();
      });

      expect(copyMock).toHaveBeenCalledTimes(2);
      expect(copyMock).toHaveBeenLastCalledWith("/repo/one");
      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect(useAnnouncerStore.getState().polite?.msg).toBe("Path copied");
    });
  });

  describe("stats refresh on open", () => {
    let savedProjects: typeof projectState.projects;

    beforeEach(() => {
      savedProjects = projectState.projects;
      projectState.projects = [
        {
          id: "project-1",
          name: "Project One",
          path: "/repo/one",
          emoji: "🌲",
          color: "#00aa00",
          lastOpened: 123,
          frecencyScore: 3.0,
          status: "active" as const,
        },
      ];
    });

    afterEach(() => {
      projectState.projects = savedProjects;
    });

    it("replaces a stale entry with the bulk reading when no push lands in flight", async () => {
      // The store missed a push, and main never repeats an unchanged payload,
      // so the open-time pull is the one reading that can repair it (#16418).
      projectStatsState.stats = {
        "project-1": {
          activeAgentCount: 0,
          waitingAgentCount: 3,
          blockedAgentCount: 2,
          oldestWaitingSince: 1_000,
          completedAgentCount: 0,
          unacknowledgedCompletedAgentCount: 0,
          snoozedAgentCount: 0,
          processCount: 2,
        },
      };
      getBulkStatsMock.mockResolvedValue({
        "project-1": {
          processCount: 0,
          terminalCount: 0,
          estimatedMemoryMB: 0,
          terminalTypes: {},
          processIds: [],
          activeAgentCount: 0,
          waitingAgentCount: 0,
          blockedAgentCount: 0,
          completedAgentCount: 0,
          unacknowledgedCompletedAgentCount: 0,
          snoozedAgentCount: 0,
        },
      });

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(setStatsMock).toHaveBeenCalledTimes(1);
      });
      // Main's reading, field for field: the stale wait and its timestamp go.
      expect(setStatsMock.mock.calls[0]![0]["project-1"]).toEqual({
        activeAgentCount: 0,
        waitingAgentCount: 0,
        blockedAgentCount: 0,
        completedAgentCount: 0,
        unacknowledgedCompletedAgentCount: 0,
        snoozedAgentCount: 0,
        processCount: 0,
      });
      await waitFor(() => {
        expect(asProject(result.current.results[0]).blockedAgentCount).toBe(0);
      });
    });

    it("writes nothing when the bulk reading matches the store", async () => {
      // Counts that are already right must not hand every subscriber a new map.
      const current = {
        activeAgentCount: 1,
        waitingAgentCount: 0,
        blockedAgentCount: 0,
        completedAgentCount: 0,
        unacknowledgedCompletedAgentCount: 0,
        snoozedAgentCount: 0,
        processCount: 1,
      };
      projectStatsState.stats = { "project-1": current };
      getBulkStatsMock.mockResolvedValue({
        "project-1": {
          ...current,
          terminalCount: 1,
          estimatedMemoryMB: 50,
          terminalTypes: {},
          processIds: [],
        },
      });

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(getBulkStatsMock).toHaveBeenCalled();
      });
      await act(async () => {});
      expect(setStatsMock).not.toHaveBeenCalled();
      expect(projectStatsState.stats["project-1"]).toBe(current);
    });

    it("drops the bulk answer when a push lands while it is in flight", async () => {
      // The reply and the push share no ordering, so a push in between may be
      // newer than anything bulk read, and main won't send it again. It carries
      // the whole map, so not even an id it left out is taken from bulk.
      projectState.projects = [
        ...projectState.projects,
        { ...projectState.projects[0]!, id: "project-2", name: "Project Two", path: "/repo/two" },
      ];
      projectStatsState.stats = {
        "project-1": { activeAgentCount: 0, waitingAgentCount: 3, processCount: 3 },
      };
      let resolveBulk!: (value: Awaited<ReturnType<typeof getBulkStatsMock>>) => void;
      getBulkStatsMock.mockReturnValue(new Promise((resolve) => (resolveBulk = resolve)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(getBulkStatsMock).toHaveBeenCalled();
      });

      const pushed = { activeAgentCount: 0, waitingAgentCount: 1, processCount: 1 };
      projectStatsState.stats = { "project-1": pushed };
      projectStatsState.pushCount++;
      const stale = {
        processCount: 0,
        terminalCount: 0,
        estimatedMemoryMB: 0,
        terminalTypes: {},
        processIds: [],
        activeAgentCount: 0,
        waitingAgentCount: 0,
        blockedAgentCount: 0,
      };
      await act(async () => {
        resolveBulk({ "project-1": stale, "project-2": { ...stale, activeAgentCount: 2 } });
      });

      expect(setStatsMock).not.toHaveBeenCalled();
      expect(projectStatsState.stats).toEqual({ "project-1": pushed });
      expect(projectStatsState.stats["project-1"]).toBe(pushed);
    });

    it("drops the bulk answer when the push in flight changed nothing", async () => {
      // A push equal to the store still says main's map was this when it was
      // sent, possibly after bulk read. The count of pushes moves, the map
      // doesn't, and the store's own reading stands.
      const current = { activeAgentCount: 1, waitingAgentCount: 0, processCount: 1 };
      projectStatsState.stats = { "project-1": current };
      let resolveBulk!: (value: Awaited<ReturnType<typeof getBulkStatsMock>>) => void;
      getBulkStatsMock.mockReturnValue(new Promise((resolve) => (resolveBulk = resolve)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(getBulkStatsMock).toHaveBeenCalled();
      });

      projectStatsState.pushCount++;
      await act(async () => {
        resolveBulk(emptyBulkStats(["project-1"]));
      });

      expect(setStatsMock).not.toHaveBeenCalled();
      expect(projectStatsState.stats["project-1"]).toBe(current);
    });

    it("never lets a closed palette's late answer overwrite a later open's", async () => {
      projectStatsState.stats = {};
      const pending: Array<(value: Awaited<ReturnType<typeof getBulkStatsMock>>) => void> = [];
      getBulkStatsMock.mockImplementation(
        () => new Promise((resolve) => pending.push(resolve as (typeof pending)[number]))
      );

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(pending).toHaveLength(1);
      });
      act(() => {
        result.current.close();
      });
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(pending).toHaveLength(2);
      });

      const fresh = { ...emptyBulkStats(["project-1"])["project-1"]!, activeAgentCount: 2 };
      await act(async () => {
        pending[1]!({ "project-1": fresh });
      });
      await waitFor(() => {
        expect(projectStatsState.stats["project-1"]?.activeAgentCount).toBe(2);
      });
      // The first open's request resolves last, with what it read earlier.
      await act(async () => {
        pending[0]!(emptyBulkStats(["project-1"]));
      });

      expect(setStatsMock).toHaveBeenCalledTimes(1);
      expect(projectStatsState.stats["project-1"]?.activeAgentCount).toBe(2);
    });

    it("seeds a project the push store has no entry for", async () => {
      projectStatsState.stats = {};
      getBulkStatsMock.mockResolvedValue({
        "project-1": {
          processCount: 2,
          terminalCount: 2,
          estimatedMemoryMB: 10,
          terminalTypes: {},
          processIds: [],
          activeAgentCount: 1,
          waitingAgentCount: 3,
          blockedAgentCount: 0,
        },
      });

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(setStatsMock).toHaveBeenCalledWith({
          "project-1": {
            activeAgentCount: 1,
            waitingAgentCount: 3,
            // Bulk cannot know this, and guessing would paint a row red.
            blockedAgentCount: 0,
            processCount: 2,
          },
        });
      });
    });

    it("does not request stats when no projects are loaded", async () => {
      const originalProjects = projectState.projects;
      projectState.projects = [];

      try {
        const { result } = renderHook(() => useProjectSwitcherPalette());

        act(() => {
          result.current.open();
        });

        await waitFor(() => {
          expect(result.current.isOpen).toBe(true);
        });
        expect(getBulkStatsMock).not.toHaveBeenCalled();
        expect(setStatsMock).not.toHaveBeenCalled();
      } finally {
        projectState.projects = originalProjects;
      }
    });

    it("tolerates a bulk stats fetch rejection without throwing or leaking", async () => {
      const unhandled = vi.fn();
      window.addEventListener("unhandledrejection", unhandled);
      getBulkStatsMock.mockRejectedValueOnce(new Error("stats failed"));

      try {
        const { result } = renderHook(() => useProjectSwitcherPalette());

        act(() => {
          result.current.open();
        });

        await waitFor(() => {
          expect(result.current.isOpen).toBe(true);
          expect(getBulkStatsMock).toHaveBeenCalledWith(["project-1"]);
        });
        // Let any pending microtask rejection settle.
        await act(async () => {
          await Promise.resolve();
        });
        expect(setStatsMock).not.toHaveBeenCalled();
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("unhandledrejection", unhandled);
      }
    });
  });

  // Classification is tested here, against raw projects plus pushed stats,
  // rather than through the component — a component fixture that restates the
  // banding rules would go on passing while this logic drifted.
  describe("Other band sort mode — issue #11455", () => {
    const base = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      name: id,
      path: `/repo/${id}`,
      emoji: "🌲",
      lastOpened: 100,
      frecencyScore: 3.0,
      status: "closed" as const,
      ...extra,
    });

    // Every signal disagrees, so each mode must produce a different order.
    const conflicting = () => [
      base("zulu", { lastOpened: 300, frecencyScore: 9.0 }),
      base("alpha", { lastOpened: 100, frecencyScore: 3.0 }),
      base("mike", { lastOpened: 500, frecencyScore: 1.0 }),
    ];

    async function openWith(mode: OtherProjectsSortMode, projects: ReturnType<typeof base>[]) {
      setOtherSortMode(mode);
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {};
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const view = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        view.result.current.open("modal");
      });
      await waitFor(() => {
        expect(view.result.current.results).toHaveLength(projects.length);
      });
      return view;
    }

    afterEach(() => {
      setOtherSortMode(DEFAULT_OTHER_PROJECTS_SORT_MODE);
    });

    const EXPECTED_ORDER: Record<OtherProjectsSortMode, string[]> = {
      mostUsed: ["zulu", "alpha", "mike"],
      recent: ["mike", "zulu", "alpha"],
      alphabetical: ["alpha", "mike", "zulu"],
    };

    it.each(OTHER_PROJECTS_SORT_MODES)("orders the Other band for %s", async (mode) => {
      const view = await openWith(mode, conflicting());
      expect(view.result.current.results.map((p) => p.id)).toEqual(EXPECTED_ORDER[mode]);
      view.unmount();
    });

    // The load-bearing orders belong to their bands, not to this preference:
    // asking for A-Z in the residual band is not asking for it everywhere, and
    // asking for Recent must not un-sort a user-curated pinned set.
    it.each(OTHER_PROJECTS_SORT_MODES)("leaves every other band untouched in %s", async (mode) => {
      const projects = [
        // Attention: severity then oldest first — the reverse of every mode here.
        base("zBlocked", { lastOpened: 9_000, frecencyScore: 50.0 }),
        base("aWaiting", { lastOpened: 100, frecencyScore: 1.0 }),
        // Pinned: alphabetical.
        base("zPinned", { pinned: true, lastOpened: 9_000, frecencyScore: 50.0 }),
        base("aPinned", { pinned: true, lastOpened: 100, frecencyScore: 1.0 }),
        // Running: most work first.
        base("aOneAgent", { lastOpened: 9_000, frecencyScore: 50.0 }),
        base("zThreeAgents", { lastOpened: 100, frecencyScore: 1.0 }),
        // Unavailable: alphabetical.
        base("zGone", { status: "missing", lastOpened: 9_000, frecencyScore: 50.0 }),
        base("aGone", { status: "missing", lastOpened: 100, frecencyScore: 1.0 }),
        ...conflicting(),
      ];
      setOtherSortMode(mode);
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        zBlocked: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          blockedAgentCount: 1,
          processCount: 0,
        },
        aWaiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
        aOneAgent: { activeAgentCount: 1, waitingAgentCount: 0, processCount: 0 },
        zThreeAgents: { activeAgentCount: 3, waitingAgentCount: 0, processCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result, unmount } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(projects.length);
      });

      const idsIn = (section: string) =>
        result.current.results
          .map(asProject)
          .filter((p) => p.section === section)
          .map((p) => p.id);

      // Blocked outranks a plain wait; a pin outranks recency; most agents
      // first; missing rows are alphabetical. None of these follow the mode.
      expect(idsIn("attention")).toEqual(["zBlocked", "aWaiting"]);
      expect(idsIn("pinned")).toEqual(["aPinned", "zPinned"]);
      expect(idsIn("running")).toEqual(["zThreeAgents", "aOneAgent"]);
      expect(idsIn("unavailable")).toEqual(["aGone", "zGone"]);
      // Only the residual band tracks the preference.
      expect(idsIn("other")).toEqual(EXPECTED_ORDER[mode]);
      unmount();
    });

    it("re-sorts on the next open when the mode changed while closed", async () => {
      const view = await openWith("mostUsed", conflicting());
      act(() => {
        view.result.current.close();
      });

      act(() => {
        setOtherSortMode("alphabetical");
      });
      act(() => {
        view.result.current.open("modal");
      });

      await waitFor(() => {
        expect(view.result.current.results.map((p) => p.id)).toEqual(["alpha", "mike", "zulu"]);
      });
      // The highlight opens on the most recently opened project whatever the
      // band's order (#18437), so the re-sort moves the row, not the pick.
      expect(view.result.current.results[view.result.current.selectedIndex]?.id).toBe("mike");
      view.unmount();
    });

    it("re-sorts the Other band without disturbing a frozen band", async () => {
      // The freeze holds a row in the band it had at open, so an agent
      // finishing mid-read can't move it. Changing an unrelated band's sort
      // order must not become a back door that releases that hold.
      const projects = [base("waiting"), ...conflicting()];
      setOtherSortMode("mostUsed");
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        waiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result, rerender, unmount } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results[0]!.id).toBe("waiting");
      });
      expect(asProject(result.current.results[0]).section).toBe("attention");
      act(() => {
        result.current.hoverRow("waiting");
      });

      // The agent finishes: live state now puts this row in Other, but the
      // freeze keeps it where the user last saw it.
      act(() => {
        projectStatsState.stats = {
          waiting: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
        };
        rerender();
      });
      expect(asProject(result.current.results[0]).section).toBe("attention");

      act(() => {
        setOtherSortMode("alphabetical");
      });

      await waitFor(() => {
        expect(result.current.results.slice(1).map((p) => p.id)).toEqual(["alpha", "mike", "zulu"]);
      });
      // Still first, still in Needs attention — the mode change reordered the
      // Other band only, and did not adopt live band membership wholesale.
      expect(result.current.results[0]!.id).toBe("waiting");
      expect(asProject(result.current.results[0]).section).toBe("attention");
      // The highlight reads the same frozen membership. Deciding it against
      // LIVE sections would see this row as Other and drag it into the reset.
      expect(result.current.results[result.current.selectedIndex]?.id).toBe("waiting");
      unmount();
    });

    it("sorts a project that registered mid-session into the new order", async () => {
      // Arrivals join the freeze at their band's end, which is a position, not
      // a ranking. The re-sort has to take them with it, or the row the user
      // watched appear is the one row their chosen order does not describe.
      const view = await openWith("mostUsed", conflicting());
      act(() => {
        projectState.projects = [...conflicting(), base("bravo")];
        view.rerender();
      });
      await waitFor(() => {
        expect(view.result.current.results.map((p) => p.id)).toEqual([
          "zulu",
          "alpha",
          "mike",
          "bravo",
        ]);
      });

      act(() => {
        setOtherSortMode("alphabetical");
      });

      await waitFor(() => {
        expect(view.result.current.results.map((p) => p.id)).toEqual([
          "alpha",
          "bravo",
          "mike",
          "zulu",
        ]);
      });
      view.unmount();
    });

    it("keeps both an arrival and a sort change that land in the same commit", async () => {
      // The re-sort and the arrival fold each rewrite the freeze through an
      // updater. A plain replacement in either would drop the other's write.
      const view = await openWith("mostUsed", conflicting());
      act(() => {
        projectState.projects = [...conflicting(), base("bravo")];
        setOtherSortMode("alphabetical");
        view.rerender();
      });

      await waitFor(() => {
        expect(view.result.current.results.map((p) => p.id)).toContain("bravo");
      });
      const ids = view.result.current.results.map((p) => p.id);
      expect(ids.filter((id) => id !== "bravo")).toEqual(["alpha", "mike", "zulu"]);
      view.unmount();
    });

    // Two bands above Other, so "top of the Other band" and "top of the list"
    // are different rows — a reset that merely went to index 0, or that cleared
    // the selection outright, would be indistinguishable without them.
    async function openBanded(mode: OtherProjectsSortMode) {
      const projects = [base("blocked"), base("waiting"), ...conflicting()];
      setOtherSortMode(mode);
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        blocked: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          blockedAgentCount: 1,
          processCount: 0,
        },
        waiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const view = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        view.result.current.open("modal");
      });
      await waitFor(() => {
        expect(view.result.current.results.map((p) => p.id)).toEqual([
          "blocked",
          "waiting",
          ...EXPECTED_ORDER[mode],
        ]);
      });
      return view;
    }

    const selectedId = (view: Awaited<ReturnType<typeof openBanded>>) =>
      view.result.current.results[view.result.current.selectedIndex]?.id;

    it("restarts the highlight at the top of the band it just reordered", async () => {
      const view = await openBanded("mostUsed");
      // Park the highlight on the band's last row, so a highlight that merely
      // followed its project would be provably somewhere else afterwards.
      act(() => {
        view.result.current.hoverRow("mike");
      });
      expect(selectedId(view)).toBe("mike");

      act(() => {
        setOtherSortMode("alphabetical");
      });

      await waitFor(() => {
        expect(view.result.current.results.slice(2).map((p) => p.id)).toEqual([
          "alpha",
          "mike",
          "zulu",
        ]);
      });
      // Asking for a different order is asking to read that band again, not to
      // be shown where the old row landed in it. The top of the BAND, not of
      // the list: the two attention rows above it keep their claim on the eye.
      expect(selectedId(view)).toBe("alpha");
      expect(view.result.current.selectedIndex).toBe(2);
      view.unmount();
    });

    it("leaves a highlight outside that band exactly where it is", async () => {
      // The control orders the Other band and says nothing about any other, so
      // a user parked in Needs attention must not be pulled out of it.
      const view = await openBanded("mostUsed");
      act(() => {
        view.result.current.hoverRow("waiting");
      });
      expect(selectedId(view)).toBe("waiting");

      act(() => {
        setOtherSortMode("alphabetical");
      });

      await waitFor(() => {
        expect(view.result.current.results.slice(2).map((p) => p.id)).toEqual([
          "alpha",
          "mike",
          "zulu",
        ]);
      });
      expect(selectedId(view)).toBe("waiting");
      view.unmount();
    });

    it("skips a row that went missing while the palette was open", async () => {
      // Missing rows keep their frozen slot, so the reset can land on one. It
      // must not: selecting a missing project opens the relocation dialog,
      // which is the right answer to a click and the wrong one to the Enter
      // that follows a reflexive reorder (the same skip `open()` makes).
      const view = await openWith("mostUsed", conflicting());
      act(() => {
        view.result.current.hoverRow("alpha");
      });
      expect(selectedId(view)).toBe("alpha");

      act(() => {
        projectState.projects = conflicting().map((project) =>
          project.id === "alpha" ? { ...project, status: "missing" as const } : project
        );
        view.rerender();
      });

      act(() => {
        setOtherSortMode("alphabetical");
      });

      // Alphabetical puts "alpha" at the top of the band, and it still renders
      // there — only the highlight steps over it.
      await waitFor(() => {
        expect(view.result.current.results.map((p) => p.id)).toEqual(["alpha", "mike", "zulu"]);
      });
      expect(selectedId(view)).toBe("mike");
      view.unmount();
    });

    it("leaves a search highlight alone when the mode changes underneath it", async () => {
      // The component renders no band headers while searching, so the control
      // is out of reach today — this pins the hook's own contract rather than a
      // journey. The rows on screen are query-ranked, so the band order this
      // changed is not what sequenced them, and seating the highlight on a
      // browse-order row would land it on whatever the search shows there.
      const view = await openWith("mostUsed", conflicting());
      act(() => {
        view.result.current.setQuery("l");
      });
      expect(view.result.current.results.map((p) => p.id)).toEqual(["zulu", "alpha"]);
      // Wrap back to the first match, so the highlight is held explicitly and
      // is NOT the row a reset would pick — alphabetical would seat it on
      // "alpha", which is where an unguarded reset lands.
      act(() => {
        view.result.current.selectNext();
        view.result.current.selectNext();
      });
      expect(view.result.current.results[view.result.current.selectedIndex]?.id).toBe("zulu");

      act(() => {
        setOtherSortMode("alphabetical");
      });

      expect(view.result.current.results[view.result.current.selectedIndex]?.id).toBe("zulu");
    });
  });

  describe("section classification", () => {
    const base = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      name: id,
      path: `/repo/${id}`,
      emoji: "🌲",
      lastOpened: 100,
      frecencyScore: 3.0,
      status: "closed" as const,
      ...extra,
    });

    it("bands every project by what it needs, not by when it was opened", async () => {
      const projects = [
        base("active", { status: "active" }),
        base("waiting"),
        base("blocked"),
        base("working"),
        base("processes"),
        base("pinnedProj", { pinned: true }),
        base("idle"),
        base("gone", { status: "missing" }),
      ];
      projectState.projects = projects;
      projectState.currentProject = { id: "active" };
      projectStatsState.stats = {
        waiting: { activeAgentCount: 0, waitingAgentCount: 2, processCount: 0 },
        blocked: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          blockedAgentCount: 1,
          processCount: 0,
        },
        working: { activeAgentCount: 3, waitingAgentCount: 0, processCount: 0 },
        processes: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 2 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(projects.length);
      });

      const sectionOf = (id: string) =>
        result.current.results.map(asProject).find((p) => p.id === id)?.section;
      expect(sectionOf("active")).toBe("current");
      expect(sectionOf("waiting")).toBe("attention");
      expect(sectionOf("blocked")).toBe("attention");
      expect(sectionOf("working")).toBe("running");
      // Bare leftover processes are residency, not intent — no Running slot.
      expect(sectionOf("processes")).toBe("other");
      expect(sectionOf("pinnedProj")).toBe("pinned");
      expect(sectionOf("idle")).toBe("other");
      expect(sectionOf("gone")).toBe("unavailable");

      // Bands appear in priority order and each appears exactly once.
      const bands: string[] = [];
      for (const project of result.current.results.map(asProject)) {
        if (bands.at(-1) !== project.section) bands.push(project.section);
      }
      expect(bands).toEqual(["current", "attention", "pinned", "running", "other", "unavailable"]);
    });

    it("gives an all-snoozed project its own band instead of the dormant catch-all", async () => {
      // The bug this feature exists to fix: a project holding three snoozed
      // agents used to fall through to Other and read as if nothing were in it.
      const projects = [
        base("snoozedProj"),
        base("emptyProj"),
        base("runningWithSnooze"),
        base("waitingWithSnooze"),
        base("pinnedSnoozed", { pinned: true }),
      ];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        snoozedProj: {
          activeAgentCount: 0,
          waitingAgentCount: 0,
          processCount: 0,
          snoozedAgentCount: 3,
        },
        // A snoozed agent alongside a genuinely working one: still Running,
        // because something really is in flight.
        runningWithSnooze: {
          activeAgentCount: 1,
          waitingAgentCount: 0,
          processCount: 0,
          snoozedAgentCount: 1,
        },
        // An unsnoozed wait still outranks everything — snooze demotes only the
        // runs it actually covers.
        waitingWithSnooze: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          processCount: 0,
          snoozedAgentCount: 1,
        },
        // An explicit pin is the stronger signal, exactly as it is for running.
        pinnedSnoozed: {
          activeAgentCount: 0,
          waitingAgentCount: 0,
          processCount: 0,
          snoozedAgentCount: 2,
        },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(projects.length);
      });

      const sectionOf = (id: string) =>
        result.current.results.map(asProject).find((p) => p.id === id)?.section;
      expect(sectionOf("snoozedProj")).toBe("snoozed");
      expect(sectionOf("emptyProj")).toBe("other");
      expect(sectionOf("runningWithSnooze")).toBe("running");
      expect(sectionOf("waitingWithSnooze")).toBe("attention");
      expect(sectionOf("pinnedSnoozed")).toBe("pinned");
    });

    it("keeps a project with only unseen completed work out of the attention band", async () => {
      const projects = [base("reviewMe"), base("ackd"), base("idle")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        reviewMe: {
          activeAgentCount: 0,
          waitingAgentCount: 0,
          processCount: 1,
          completedAgentCount: 1,
          unacknowledgedCompletedAgentCount: 1,
          oldestUnacknowledgedCompletionAt: 5_000,
          latestUnacknowledgedCompletionAt: 5_000,
        },
        // Acknowledged completion falls through — reviewed work stays quiet.
        ackd: {
          activeAgentCount: 0,
          waitingAgentCount: 0,
          processCount: 1,
          completedAgentCount: 1,
          unacknowledgedCompletedAgentCount: 0,
          latestCompletionAt: 4_000,
        },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const sectionOf = (id: string) =>
        result.current.results.map(asProject).find((p) => p.id === id)?.section;
      // A finished agent is not an ask (#18437): the row reports it, but it is
      // filed by its other state, the same as reviewed work.
      expect(sectionOf("reviewMe")).toBe("other");
      expect(sectionOf("ackd")).toBe("other");
    });

    it("sorts attention as blocked, then waits, and leaves completions out of it", async () => {
      const projects = [base("newDone"), base("oldDone"), base("waitProj"), base("blockedProj")];
      projectState.projects = projects;
      projectState.currentProject = null;
      const completion = (at: number) => ({
        activeAgentCount: 0,
        waitingAgentCount: 0,
        processCount: 0,
        completedAgentCount: 1,
        unacknowledgedCompletedAgentCount: 1,
        oldestUnacknowledgedCompletionAt: at,
        latestUnacknowledgedCompletionAt: at,
      });
      projectStatsState.stats = {
        newDone: completion(9_000),
        oldDone: completion(1_000),
        waitProj: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          processCount: 0,
          oldestWaitingSince: 8_000,
        },
        blockedProj: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          blockedAgentCount: 1,
          processCount: 0,
          oldestWaitingSince: 50_000,
        },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(4);
      });

      // Severity tiers: blocked → waiting. Completions are not asks (#18437).
      const sections = result.current.results.map(asProject).map((p) => [p.id, p.section]);
      expect(sections.slice(0, 2)).toEqual([
        ["blockedProj", "attention"],
        ["waitProj", "attention"],
      ]);
      expect(
        sections
          .slice(2)
          .map(([id, section]) => `${section}:${id}`)
          .sort()
      ).toEqual(["other:newDone", "other:oldDone"]);
    });

    it("orders Running by agent count, then the freshest working transition", async () => {
      const projects = [
        base("staleWork", { lastOpened: 9_000 }),
        base("freshWork", { lastOpened: 100 }),
        base("busiest", { lastOpened: 50 }),
      ];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        staleWork: {
          activeAgentCount: 1,
          waitingAgentCount: 0,
          processCount: 0,
          latestWorkingSince: 1_000,
        },
        freshWork: {
          activeAgentCount: 1,
          waitingAgentCount: 0,
          processCount: 0,
          latestWorkingSince: 9_000,
        },
        busiest: {
          activeAgentCount: 3,
          waitingAgentCount: 0,
          processCount: 0,
          latestWorkingSince: 500,
        },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      // busiest leads on agent count; between equals, the freshest working
      // transition wins even though its lastOpened is older.
      expect(result.current.results.map((p) => p.id)).toEqual([
        "busiest",
        "freshWork",
        "staleWork",
      ]);
    });

    it("seeds Running order from bulk stats when no push has arrived", async () => {
      const projects = [base("first", { lastOpened: 9_000 }), base("second", { lastOpened: 100 })];
      projectState.projects = projects;
      projectState.currentProject = null;
      // Cold renderer: nothing pushed yet — the bulk seed is the only source.
      projectStatsState.stats = {};
      const bulk = emptyBulkStats(projects.map((p) => p.id));
      bulk.first!.activeAgentCount = 1;
      bulk.first!.latestWorkingSince = 1_000;
      bulk.second!.activeAgentCount = 1;
      bulk.second!.latestWorkingSince = 9_000;
      getBulkStatsMock.mockResolvedValue(bulk);

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(setStatsMock).toHaveBeenCalled();
      });
      act(() => {
        rerender();
      });

      // The open froze a guess before the seed landed; the seed resolves it in
      // place. Without latestWorkingSince riding the bulk contract this would
      // fall back to lastOpened and invert — and without the regroup it would
      // stay inverted for the whole session, since unchanged pushes are
      // suppressed and the freeze would hold the placeholder ordering.
      await waitFor(() => {
        expect(result.current.results.map((p) => p.id)).toEqual(["second", "first"]);
      });
      expect(result.current.results.map(asProject).every((p) => p.section === "running")).toBe(
        true
      );
    });

    it("regroups a cold session in place when stats arrive, then holds", async () => {
      const projects = [base("quiet"), base("busy"), base("stuck")];
      projectState.projects = projects;
      projectState.currentProject = null;
      // No push has reached this view, so every row reads as zero agents.
      projectStatsState.stats = {};
      const bulk = emptyBulkStats(projects.map((p) => p.id));
      bulk.busy!.activeAgentCount = 2;
      bulk.stuck!.waitingAgentCount = 1;
      getBulkStatsMock.mockResolvedValue(bulk);

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });

      // The freeze taken at open put everything in one band.
      expect(result.current.results.map(asProject).every((p) => p.section === "other")).toBe(true);

      await waitFor(() => {
        expect(setStatsMock).toHaveBeenCalled();
      });
      act(() => {
        rerender();
      });

      // Bands and within-band order both come from the real data, without the
      // user closing and reopening the palette.
      await waitFor(() => {
        expect(result.current.results.map(asProject).map((p) => [p.id, p.section])).toEqual([
          ["stuck", "attention"],
          ["busy", "running"],
          ["quiet", "other"],
        ]);
      });

      // The regroup is spent: the session is now a decision, so a later change
      // is held exactly as it would have been on a warm open.
      act(() => {
        projectStatsState.stats = {
          quiet: { activeAgentCount: 4, waitingAgentCount: 0, processCount: 4 },
          busy: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
          stuck: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
        };
        rerender();
      });

      expect(result.current.results.map(asProject).map((p) => [p.id, p.section])).toEqual([
        ["stuck", "attention"],
        ["busy", "running"],
        ["quiet", "other"],
      ]);
      expect(asProject(result.current.results[2]).activeAgentCount).toBe(4);
    });

    it("never preselects an unavailable row while an available one exists", async () => {
      const projects = [
        base("active", { status: "active" }),
        base("gone", { status: "missing" }),
        base("healthy"),
      ];
      projectState.projects = projects;
      projectState.currentProject = { id: "active" };
      projectStatsState.stats = {};
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const selected = result.current.results[result.current.selectedIndex]!;
      // Enter-on-open must land on a switchable row, never the relocation
      // dialog a missing row would open.
      expect(selected.id).toBe("healthy");
    });

    it("still preselects something when every other project is missing", async () => {
      const projects = [base("active", { status: "active" }), base("gone", { status: "missing" })];
      projectState.projects = projects;
      projectState.currentProject = { id: "active" };
      projectStatsState.stats = {};
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });

      const selected = result.current.results[result.current.selectedIndex]!;
      // The fallback chain lands on the missing row rather than nothing — a
      // selectable row is required for the keyboard contract, and selecting it
      // routes to relocation, which is the only useful action left.
      expect(selected.id).toBe("gone");
    });

    it("sorts attention by blocked first, then by the oldest wait", async () => {
      const projects = [base("newWait"), base("oldWait"), base("blockedProj")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        newWait: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          processCount: 0,
          oldestWaitingSince: 9_000,
        },
        oldWait: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          processCount: 0,
          oldestWaitingSince: 1_000,
        },
        blockedProj: {
          activeAgentCount: 0,
          waitingAgentCount: 1,
          blockedAgentCount: 1,
          processCount: 0,
          oldestWaitingSince: 50_000,
        },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(projects.map((p) => p.id)));

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      // A stopped agent outranks a long wait; among plain waits, oldest first.
      expect(result.current.results.map((p) => p.id)).toEqual([
        "blockedProj",
        "oldWait",
        "newWait",
      ]);
    });

    it("holds the order and the bands still while the palette is open", async () => {
      const projects = [base("waiting"), base("idle")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        waiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["waiting", "idle"]));

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results[0]!.id).toBe("waiting");
      });
      expect(asProject(result.current.results[0]).section).toBe("attention");

      // The agent finishes while the user is reading the list, and the push
      // that carries it also fills in the row that had no entry at open. A
      // partial map is not a cold session, so this must not unlock the freeze.
      act(() => {
        projectStatsState.stats = {
          waiting: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
          idle: { activeAgentCount: 3, waitingAgentCount: 0, processCount: 3 },
        };
        rerender();
      });

      // The row keeps its slot and its band, so nothing moves under the pointer.
      expect(result.current.results[0]!.id).toBe("waiting");
      expect(asProject(result.current.results[0]).section).toBe("attention");
      // Content underneath is live, though.
      expect(asProject(result.current.results[0]).waitingAgentCount).toBe(0);
      expect(asProject(result.current.results[1]).section).toBe("other");
      expect(asProject(result.current.results[1]).activeAgentCount).toBe(3);
    });

    it("opens the action palette's `/` as a fresh, held modal after the toolbar dropdown opened and closed", async () => {
      const projects = [base("waiting"), base("idle")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        waiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      // Both openings fetch bulk stats; answering with the store's own counts
      // keeps the dropdown's fetch from erasing the wait before the modal opens.
      answerBulkStatsLikeTheStore({ zeroFillRequested: true });

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());

      // The toolbar dropdown, opened and dismissed. Closing it leaves the
      // shared controller in dropdown mode, where the store slot alone opens
      // nothing.
      act(() => {
        result.current.open("dropdown");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(2);
      });
      act(() => {
        result.current.close();
      });
      expect(result.current.mode).toBe("dropdown");
      expect(result.current.isOpen).toBe(false);

      // What `/` in the action palette reaches: `onSearchProjects("")`, which
      // the modal layer binds to this controller's modal `open`.
      act(() => {
        result.current.open("modal", { query: "" });
      });

      expect(result.current.mode).toBe("modal");
      expect(result.current.isOpen).toBe(true);
      expect(usePaletteStore.getState().activePaletteId).toBe("project-switcher");
      expect(result.current.query).toBe("");
      await waitFor(() => {
        expect(result.current.results[0]!.id).toBe("waiting");
      });
      expect(result.current.results[result.current.selectedIndex]?.id).toBe("waiting");

      // And the order is frozen for this session like any other opening's,
      // while the rows' counts stay live.
      act(() => {
        projectStatsState.stats = {
          waiting: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
          idle: { activeAgentCount: 0, waitingAgentCount: 2, processCount: 0 },
        };
        rerender();
      });
      expect(result.current.results.map((p) => p.id)).toEqual(["waiting", "idle"]);
      expect(asProject(result.current.results[0]).section).toBe("attention");
      expect(asProject(result.current.results[0]).waitingAgentCount).toBe(0);
      expect(asProject(result.current.results[1]).waitingAgentCount).toBe(2);
    });

    it("starts the action palette's `/` on the opening's own row, not one a slot takeover left highlighted", async () => {
      const projects = [base("waiting"), base("idle")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        waiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      answerBulkStatsLikeTheStore({ zeroFillRequested: true });

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results[0]!.id).toBe("waiting");
      });
      act(() => {
        result.current.hoverRow("idle");
      });
      expect(result.current.results[result.current.selectedIndex]?.id).toBe("idle");

      // The action palette takes the slot (its own chord), which closes the
      // switcher without `close()`, so the highlight is still on `idle`.
      act(() => {
        usePaletteStore.getState().openPalette("action");
      });
      expect(result.current.isOpen).toBe(false);

      // `/` from there: the controller's opening, which picks its own row.
      act(() => {
        result.current.open("modal", { query: "" });
      });
      expect(result.current.isOpen).toBe(true);
      expect(result.current.results[result.current.selectedIndex]?.id).toBe("waiting");
    });

    it("regroups a project that registers while the session is still a guess", async () => {
      const first = base("first");
      const late = base("late");
      projectState.projects = [first];
      projectState.currentProject = null;
      projectStatsState.stats = {};
      getBulkStatsMock.mockResolvedValue({});

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });

      // Registered before anything hydrated, so it joins the pending regroup
      // rather than being locked at the band its missing stats implied.
      act(() => {
        projectState.projects = [first, late];
        rerender();
      });
      act(() => {
        projectStatsState.stats = {
          first: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
        };
        rerender();
      });
      expect(result.current.results.map(asProject).find((p) => p.id === "late")!.section).toBe(
        "other"
      );

      act(() => {
        projectStatsState.stats = {
          first: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
          late: { activeAgentCount: 2, waitingAgentCount: 0, processCount: 2 },
        };
        rerender();
      });

      await waitFor(() => {
        expect(result.current.results.map(asProject).find((p) => p.id === "late")!.section).toBe(
          "running"
        );
      });
    });

    it("waits for every guessed row, and a removed one stops holding it up", async () => {
      const first = base("first");
      const removed = base("removed");
      projectState.projects = [first, removed];
      projectState.currentProject = null;
      projectStatsState.stats = {};
      getBulkStatsMock.mockResolvedValue({});

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });

      // One row resolves, the other has not: a partial answer must not move
      // rows, or the list would regroup in installments under the pointer.
      act(() => {
        projectStatsState.stats = {
          first: { activeAgentCount: 2, waitingAgentCount: 0, processCount: 2 },
        };
        rerender();
      });
      expect(result.current.results.map(asProject).find((p) => p.id === "first")!.section).toBe(
        "other"
      );
      expect(
        result.current.results.map(asProject).find((p) => p.id === "first")!.activeAgentCount
      ).toBe(2);

      // The unresolved row goes away, so nothing is a guess any more.
      act(() => {
        projectState.projects = [first];
        rerender();
      });

      await waitFor(() => {
        expect(asProject(result.current.results[0]).section).toBe("running");
      });
    });

    it("treats an active-only stats map as a guess for the rows that can switch", async () => {
      const projects = [base("active", { status: "active" }), base("busy")];
      projectState.projects = projects;
      projectState.currentProject = { id: "active" };
      // The active row is keyed, but nothing is known about the switch target,
      // so this session is still a guess despite a non-empty map.
      projectStatsState.stats = {
        active: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
      };
      const bulk = emptyBulkStats(projects.map((p) => p.id));
      bulk.busy!.activeAgentCount = 2;
      getBulkStatsMock.mockResolvedValue(bulk);

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      expect(result.current.results.map(asProject).find((p) => p.id === "busy")!.section).toBe(
        "other"
      );

      await waitFor(() => {
        expect(setStatsMock).toHaveBeenCalled();
      });
      act(() => {
        rerender();
      });

      await waitFor(() => {
        expect(result.current.results.map(asProject).find((p) => p.id === "busy")!.section).toBe(
          "running"
        );
      });
    });

    it("holds a project that arrives after the freeze just as still", async () => {
      projectState.projects = [base("first")];
      projectState.currentProject = null;
      // Keyed and idle, not absent: this session opens on real data, so the
      // freeze is a decision from the start and no regroup is pending.
      projectStatsState.stats = {
        first: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["first"]));

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(1);
      });

      // A second window registers a project while this palette sits open.
      act(() => {
        projectState.projects = [base("first"), base("late")];
        rerender();
      });
      await waitFor(() => {
        expect(result.current.results.map((p) => p.id)).toEqual(["first", "late"]);
      });
      expect(asProject(result.current.results[1]).section).toBe("other");

      // Its agents start working. A late arrival left outside the freeze would
      // jump into the running band above "first"; a frozen one stays put.
      act(() => {
        projectStatsState.stats = {
          late: { activeAgentCount: 2, waitingAgentCount: 0, processCount: 2 },
        };
        rerender();
      });

      expect(result.current.results.map((p) => p.id)).toEqual(["first", "late"]);
      expect(asProject(result.current.results[1]).section).toBe("other");
      expect(asProject(result.current.results[1]).activeAgentCount).toBe(2);
    });

    it("re-bands on the next open", async () => {
      const projects = [base("waiting"), base("idle")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        waiting: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["waiting", "idle"]));

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(asProject(result.current.results[0]).section).toBe("attention");
      });

      act(() => {
        result.current.close();
      });
      act(() => {
        projectStatsState.stats = {
          waiting: { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 },
        };
        // A real stats push updates the store and renders; the layout captured
        // on the next open has to come from that render, not the one before it.
        rerender();
      });
      act(() => {
        result.current.open("modal");
      });

      await waitFor(() => {
        expect(result.current.results.map(asProject).every((p) => p.section !== "attention")).toBe(
          true
        );
      });
    });

    it("carries pushed blocked and wait-age data through to the row", async () => {
      const projects = [base("p")];
      projectState.projects = projects;
      projectState.currentProject = null;
      projectStatsState.stats = {
        p: {
          activeAgentCount: 0,
          waitingAgentCount: 3,
          blockedAgentCount: 1,
          oldestWaitingSince: 4_242,
          processCount: 0,
        },
      };
      answerBulkStatsLikeTheStore();

      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open("modal");
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(1);
      });
      const row = asProject(result.current.results[0]);
      expect(row.blockedAgentCount).toBe(1);
      expect(row.oldestWaitingSince).toBe(4_242);
      expect(row.section).toBe("attention");
    });
  });

  // #11071: browse used to render a narrower list than the one selectedIndex
  // walked, so arrowing could land on a project that was never on screen — no
  // highlight, and Enter switched to an off-screen project. `results` is the
  // single array the palette renders, sections and indexes; the guarantee has
  // to survive now that browse is section-ordered rather than flat.
  describe("browse list — issue #11071", () => {
    const interleaved = [
      {
        id: "current",
        name: "Current Project",
        path: "/repo/current",
        emoji: "🌲",
        color: "#00aa00",
        lastOpened: 300,
        frecencyScore: 10.0,
        status: "active" as const,
      },
      {
        id: "closed",
        name: "Closed Project",
        path: "/repo/closed",
        emoji: "🌿",
        color: "#00bb00",
        lastOpened: 200,
        frecencyScore: 7.0,
        status: "closed" as const,
      },
      {
        id: "background",
        name: "Background Project",
        path: "/repo/background",
        emoji: "🌴",
        color: "#00cc00",
        lastOpened: 100,
        frecencyScore: 3.0,
        status: "background" as const,
      },
    ];

    beforeEach(() => {
      projectState.projects = interleaved;
      projectState.currentProject = { id: "current" };
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(interleaved.map((p) => p.id)));
    });

    async function openIn(mode: "modal" | "dropdown") {
      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open(mode);
      });
      await waitFor(() => {
        expect(result.current.isOpen).toBe(true);
      });
      return result;
    }

    it("lists every project in the same order in both modes", async () => {
      const modal = await openIn("modal");
      await waitFor(() => {
        expect(modal.current.results).toHaveLength(3);
      });
      const modalOrder = modal.current.results.map((p) => p.id);
      const modalSections = modal.current.results.map(asProject).map((p) => p.section);

      const dropdown = await openIn("dropdown");
      await waitFor(() => {
        expect(dropdown.current.results).toHaveLength(3);
      });

      // Compared in order, not as sets: the two surfaces previously agreed on
      // neither scope nor grouping, and membership alone would not catch that.
      expect(dropdown.current.results.map((p) => p.id)).toEqual(modalOrder);
      expect(dropdown.current.results.map(asProject).map((p) => p.section)).toEqual(modalSections);
      expect(modalOrder).toContain("closed");
    });

    it("visits every result exactly once per cycle and never lands off-list", async () => {
      const result = await openIn("modal");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const size = result.current.results.length;
      const visited: string[] = [];
      for (let step = 0; step < size; step++) {
        const selected = result.current.results[result.current.selectedIndex];
        // Asserting "defined" alone would pass even if the selection never
        // moved — the identities have to be collected and compared.
        expect(selected).toBeDefined();
        visited.push(selected!.id);
        act(() => {
          result.current.selectNext();
        });
      }
      expect(new Set(visited).size).toBe(size);
      expect([...visited].sort()).toEqual(result.current.results.map((p) => p.id).sort());

      // One more step wraps back to where the cycle began.
      expect(result.current.results[result.current.selectedIndex]!.id).toBe(visited[0]);

      const backwards: string[] = [];
      for (let step = 0; step < size; step++) {
        act(() => {
          result.current.selectPrevious();
        });
        const selected = result.current.results[result.current.selectedIndex];
        expect(selected).toBeDefined();
        backwards.push(selected!.id);
      }
      expect(new Set(backwards).size).toBe(size);
    });

    // Folding a band (#11943) is the first thing that ever removed rows from
    // browse, which puts it squarely on top of the invariant this describe
    // exists to protect: whatever `results` holds must be on screen, because
    // the highlight, `aria-activedescendant` and Enter all read it by index.
    describe("folded bands", () => {
      it("drops a folded band's rows from results while keeping its header", async () => {
        collapseBand("current");
        const result = await openIn("modal");

        await waitFor(() => {
          expect(result.current.results).toHaveLength(2);
        });
        expect(result.current.results.map(asProject).map((p) => p.section)).not.toContain(
          "current"
        );

        // The band still has to say it exists, or there is no way to unfold it.
        const current = result.current.browseBands.find((band) => band.key === "current");
        expect(current).toMatchObject({ collapsed: true, itemCount: 1 });
      });

      it("counts a folded band's projects even though none of them render", async () => {
        const result = await openIn("modal");
        await waitFor(() => {
          expect(result.current.results).toHaveLength(3);
        });
        const before = result.current.browseBands.map((band) => ({
          key: band.key,
          itemCount: band.itemCount,
        }));

        act(() => {
          collapseBand("other");
        });

        await waitFor(() => {
          expect(result.current.browseBands.some((band) => band.collapsed)).toBe(true);
        });
        // Same bands, same counts — folding changes what renders, not what exists.
        expect(
          result.current.browseBands.map((band) => ({ key: band.key, itemCount: band.itemCount }))
        ).toEqual(before);
      });

      it("never steps onto a row that folding took off screen", async () => {
        collapseBand("current");
        const result = await openIn("modal");
        await waitFor(() => {
          expect(result.current.results).toHaveLength(2);
        });

        const visible = new Set(result.current.results.map((row) => row.id));
        for (let step = 0; step < 6; step++) {
          const selected = result.current.results[result.current.selectedIndex];
          expect(selected).toBeDefined();
          expect(visible.has(selected!.id)).toBe(true);
          act(() => {
            result.current.selectNext();
          });
        }
      });

      it("preselects a visible row rather than a folded band's project", async () => {
        collapseBand("other");
        const result = await openIn("modal");

        await waitFor(() => {
          expect(result.current.results.length).toBeGreaterThan(0);
        });
        const selected = result.current.results[result.current.selectedIndex];
        expect(selected).toBeDefined();
        expect(asProject(selected).section).not.toBe("other");
      });

      it("falls back to the first visible row when the selected band folds under it", async () => {
        const result = await openIn("modal");
        await waitFor(() => {
          expect(result.current.results).toHaveLength(3);
        });

        const selected = asProject(result.current.results[result.current.selectedIndex]);
        act(() => {
          collapseBand(selected.section);
        });

        await waitFor(() => {
          expect(result.current.results.map((row) => row.id)).not.toContain(selected.id);
        });
        // Derived at read time, so it lands on a rendered row in the same commit
        // rather than pointing at the vanished one for a frame.
        expect(result.current.selectedIndex).toBe(0);
        expect(result.current.results[result.current.selectedIndex]).toBeDefined();
      });

      it("holds still and commits nothing when every band is folded", async () => {
        for (const section of PROJECT_SECTION_ORDER) collapseBand(section);
        const result = await openIn("modal");

        await waitFor(() => {
          expect(result.current.results).toHaveLength(0);
        });

        // Stepping an empty domain must be a no-op rather than a wrap that
        // divides by its own length, and Enter must not reach for `results[0]`.
        act(() => {
          result.current.selectNext();
          result.current.selectPrevious();
          result.current.confirmSelection();
        });
        expect(result.current.selectedIndex).toBe(0);
        expect(projectState.switchProject).not.toHaveBeenCalled();
        expect(projectState.reopenProject).not.toHaveBeenCalled();
        // The headers survive, which is the only way back.
        expect(result.current.browseBands.length).toBeGreaterThan(0);
      });

      it("still finds a folded band's project by name", async () => {
        // Folding is a browse-layout choice. A query that silently skipped its
        // own matches would make projects look deleted.
        collapseBand("other");
        const result = await openIn("modal");
        await waitFor(() => {
          expect(result.current.results.length).toBeGreaterThan(0);
        });

        const hidden = "Background Project";
        act(() => {
          result.current.setQuery("Background");
        });

        // Settle first. The deferred-query frame serves the unfolded browse list
        // by design, so asserting straight away would pass even if the ranking
        // itself only ever saw the visible rows.
        await waitFor(() => {
          expect(result.current.isRankedSearch).toBe(true);
          expect(result.current.isFiltering).toBe(false);
        });
        expect(result.current.results.map((row) => row.name)).toContain(hidden);

        act(() => {
          result.current.setQuery("");
        });
        await waitFor(() => {
          expect(result.current.results.map((row) => row.name)).not.toContain(hidden);
        });
      });
    });

    it("confirmSelection switches to the highlighted project", async () => {
      const result = await openIn("modal");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const highlighted = result.current.results[result.current.selectedIndex]!;
      expect(highlighted.isActive).toBe(false);

      act(() => {
        result.current.confirmSelection();
      });

      await waitFor(() => {
        const called =
          projectState.switchProject.mock.calls.length +
          projectState.reopenProject.mock.calls.length;
        expect(called).toBeGreaterThan(0);
      });
      const target =
        projectState.switchProject.mock.calls[0]?.[0] ??
        projectState.reopenProject.mock.calls[0]?.[0];
      expect(target).toBe(highlighted.id);
    });

    it("suppresses the dropdown's close-autofocus only for the close that commits a switch", async () => {
      const result = await openIn("dropdown");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      // Nothing armed by merely opening, and asking disarms nothing.
      expect(result.current.consumeCloseAutoFocusSuppression()).toBe(false);

      const target = asProject(result.current.results.find((project) => !project.isActive));
      act(() => {
        void result.current.selectProject(target);
      });
      await waitFor(() => {
        expect(result.current.isOpen).toBe(false);
      });
      // Armed exactly once: the shell asks on close and the answer is spent.
      expect(result.current.consumeCloseAutoFocusSuppression()).toBe(true);
      expect(result.current.consumeCloseAutoFocusSuppression()).toBe(false);
    });

    it("does not suppress the modal's close-autofocus or a plain dismissal", async () => {
      const modal = await openIn("modal");
      await waitFor(() => {
        expect(modal.current.results).toHaveLength(3);
      });
      const target = asProject(modal.current.results.find((project) => !project.isActive));
      act(() => {
        void modal.current.selectProject(target);
      });
      await waitFor(() => {
        expect(modal.current.isOpen).toBe(false);
      });
      expect(modal.current.consumeCloseAutoFocusSuppression()).toBe(false);

      const dropdown = await openIn("dropdown");
      act(() => {
        dropdown.current.close();
      });
      expect(dropdown.current.consumeCloseAutoFocusSuppression()).toBe(false);
    });

    it("treats picking the current project as a dismissal, not a dead end", async () => {
      const result = await openIn("modal");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const current = asProject(result.current.results.find((project) => project.isActive));

      act(() => {
        void result.current.selectProject(current);
      });

      await waitFor(() => {
        expect(result.current.isOpen).toBe(false);
      });
      // Nothing to switch to — but the palette must not just sit there.
      expect(projectState.switchProject).not.toHaveBeenCalled();
      expect(projectState.reopenProject).not.toHaveBeenCalled();
    });

    it("preselects the first row that isn't the active project, in either mode", async () => {
      for (const mode of ["modal", "dropdown"] as const) {
        const result = await openIn(mode);
        await waitFor(() => {
          expect(result.current.results).toHaveLength(3);
        });
        expect(result.current.results[result.current.selectedIndex]!.isActive).toBe(false);
        expect(result.current.selectedIndex).toBe(1);
      }
    });

    it("keeps the highlight on the selected project when a row above it disappears", async () => {
      const withThreeVisible = [
        interleaved[0]!,
        { ...interleaved[2]!, id: "bg-a", name: "Background A", lastOpened: 250 },
        { ...interleaved[2]!, id: "bg-b", name: "Background B", lastOpened: 150 },
        { ...interleaved[2]!, id: "bg-c", name: "Background C", lastOpened: 50 },
      ];
      projectState.projects = withThreeVisible;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(withThreeVisible.map((p) => p.id)));

      const { result, rerender } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open("modal");
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(4);
      });

      // Land on a middle row so there is a row above it to remove.
      act(() => {
        result.current.selectNext();
      });
      act(() => {
        result.current.selectNext();
      });
      const held = result.current.results[result.current.selectedIndex]!.id;
      const above = result.current.results
        .slice(0, result.current.selectedIndex)
        .map((p) => p.id)
        .find((id) => id !== held);
      expect(above).toBeDefined();

      act(() => {
        projectState.projects = withThreeVisible.filter((p) => p.id !== above);
        rerender();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      // The highlight tracks the PROJECT, not the slot it used to occupy.
      expect(result.current.results[result.current.selectedIndex]!.id).toBe(held);
    });

    it("finds any project by search regardless of its state", async () => {
      const result = await openIn("modal");
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      act(() => {
        result.current.setQuery("Closed");
      });

      await waitFor(() => {
        expect(result.current.results.map((p) => p.id)).toContain("closed");
      });
    });

    it("counts non-active agents in the badge totals", async () => {
      getBulkStatsMock.mockResolvedValue({
        ...emptyBulkStats(interleaved.map((p) => p.id)),
        closed: {
          processCount: 0,
          terminalCount: 0,
          estimatedMemoryMB: 0,
          terminalTypes: {},
          processIds: [],
          activeAgentCount: 0,
          waitingAgentCount: 2,
          blockedAgentCount: 0,
        },
      });

      const result = await openIn("modal");

      await waitFor(() => {
        expect(result.current.nonActiveAgentCounts.waitingAgentCount).toBe(2);
      });
      // One project needs attention, not two agents' worth of obligation.
      expect(result.current.nonActiveAgentCounts.waitingProjectCount).toBe(1);
    });
  });
  /**
   * The switcher's resume dot (#11801) is drawn from a count main derives. The
   * renderer's only job is to carry it across unchanged — and the distinction
   * between "not counted yet" and "counted zero" is the thing that has to
   * survive, since the two render identically and only differ in what the row
   * is entitled to claim later.
   */
  describe("resumable agent count mapping", () => {
    const withCounts: ProjectFixture[] = [
      {
        id: "unknown",
        name: "Never counted",
        path: "/repo/unknown",
        emoji: "🌲",
        lastOpened: 3,
        status: "background",
      },
      {
        id: "zero",
        name: "Counted empty",
        path: "/repo/zero",
        emoji: "🌲",
        lastOpened: 2,
        status: "background",
        resumableAgentCount: 0,
      },
      {
        id: "some",
        name: "Counted three",
        path: "/repo/some",
        emoji: "🌲",
        lastOpened: 1,
        status: "background",
        resumableAgentCount: 3,
      },
    ];

    it("carries absent, zero and positive counts through without collapsing them", async () => {
      projectState.projects = withCounts;
      projectState.currentProject = null;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["unknown", "zero", "some"]));

      const { result } = renderHook(() => useProjectSwitcherPalette());

      act(() => {
        result.current.open();
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });

      const byId = new Map(
        result.current.results.map(asProject).map((r) => [r.id, r.resumableAgentCount])
      );
      // A `?? 0` here would make the first two indistinguishable, and the row
      // would start claiming "restores nothing" about a project nobody counted.
      expect(byId.get("unknown")).toBeUndefined();
      expect(byId.get("zero")).toBe(0);
      expect(byId.get("some")).toBe(3);
    });
  });
});

describe("assistant presence banding (#11806)", () => {
  // Well in the past, so a wait stamped after it counts as unseen and one
  // stamped before it counts as already looked at.
  const LAST_OPENED = 1_000_000;

  const assistantProjects: ProjectFixture[] = [
    {
      id: "project-1",
      name: "Project One",
      path: "/repo/one",
      emoji: "🌲",
      lastOpened: LAST_OPENED,
      frecencyScore: 3.0,
      status: "background",
    },
  ];

  let savedProjects: typeof projectState.projects;

  beforeEach(() => {
    savedProjects = projectState.projects;
    projectState.projects = assistantProjects;
    vi.clearAllMocks();
    projectState.currentProject = null;
    projectStatsState.stats = {};
    answerBulkStatsLikeTheStore();
    setStatsMock.mockImplementation((stats: typeof projectStatsState.stats) => {
      projectStatsState.stats = stats;
    });
    usePaletteStore.setState({ activePaletteId: null });
    // Persisted and app-global (#11943) — a fold set by one case is otherwise
    // still in force for every case after it.
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: {} });
  });

  afterEach(() => {
    projectState.projects = savedProjects;
  });

  async function openWithStats(stats: (typeof projectStatsState.stats)[string]) {
    projectStatsState.stats = { "project-1": stats };
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(result.current.results).toHaveLength(1);
    });
    return result;
  }

  const idle = { activeAgentCount: 0, waitingAgentCount: 0, processCount: 0 };

  it("lifts a project whose only live thing is a working assistant into Running", async () => {
    const result = await openWithStats({ ...idle, assistantState: "working" });

    await waitFor(() => {
      expect(asProject(result.current.results[0]).section).toBe("running");
    });
  });

  it("keeps an assistant parked at its prompt out of Needs attention", async () => {
    // Its resting state. A band that fills up with these stops meaning
    // anything, which is the whole point of the restraint.
    const result = await openWithStats({
      ...idle,
      assistantState: "waiting",
      assistantWaitingReason: "prompt",
      assistantStateSince: LAST_OPENED - 60_000,
    });

    await waitFor(() => {
      expect(asProject(result.current.results[0]).section).toBe("other");
    });
  });

  it("escalates a wait that started after the user was last in the project", async () => {
    const result = await openWithStats({
      ...idle,
      assistantState: "waiting",
      assistantWaitingReason: "prompt",
      assistantStateSince: LAST_OPENED + 60_000,
    });

    await waitFor(() => {
      expect(asProject(result.current.results[0]).section).toBe("attention");
    });
  });

  it("never lets assistant presence reach the tray badge", async () => {
    const assistantOnly = await openWithStats({
      ...idle,
      assistantState: "waiting",
      assistantWaitingReason: "error",
      assistantStateSince: LAST_OPENED + 60_000,
    });

    await waitFor(() => {
      // The row IS escalated — so the zeros below are the badge declining to
      // count it, not the fixture simply being empty.
      expect(asProject(assistantOnly.current.results[0]).section).toBe("attention");
    });
    // The badge answers "how many places are waiting on me?" — the assistant
    // is not an interruption the user is owed.
    expect(assistantOnly.current.nonActiveAgentCounts.waitingAgentCount).toBe(0);
    expect(assistantOnly.current.nonActiveAgentCounts.waitingProjectCount).toBe(0);
    expect(assistantOnly.current.nonActiveAgentCounts.activeAgentCount).toBe(0);

    // The control: the same badge does count a real worker, so the machinery
    // under test is live rather than inert.
    const withWorker = await openWithStats({
      ...idle,
      waitingAgentCount: 1,
      assistantState: "working",
    });
    await waitFor(() => {
      expect(withWorker.current.nonActiveAgentCounts.waitingAgentCount).toBe(1);
    });
    expect(withWorker.current.nonActiveAgentCounts.waitingProjectCount).toBe(1);
  });

  it("carries the assistant fields off the push store onto the row", async () => {
    const result = await openWithStats({
      ...idle,
      assistantState: "waiting",
      assistantWaitingReason: "question",
      assistantStateSince: 4_242,
    });

    await waitFor(() => {
      const row = asProject(result.current.results[0]);
      expect(row.assistantState).toBe("waiting");
      expect(row.assistantWaitingReason).toBe("question");
      expect(row.assistantStateSince).toBe(4_242);
    });
  });

  it("seeds the assistant fields from bulk stats when no push has landed", async () => {
    // The cold-start path. A seed that dropped these would render an
    // assistant-only project as dormant until some unrelated tally moved.
    getBulkStatsMock.mockResolvedValue({
      "project-1": {
        ...emptyBulkStats(["project-1"])["project-1"],
        assistantState: "waiting",
        assistantWaitingReason: "approval",
        assistantStateSince: 7_000,
      },
    });

    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });

    await waitFor(() => {
      expect(setStatsMock).toHaveBeenCalled();
    });
    const seeded = setStatsMock.mock.calls.at(-1)![0] as typeof projectStatsState.stats;
    expect(seeded["project-1"]!.assistantState).toBe("waiting");
    expect(seeded["project-1"]!.assistantWaitingReason).toBe("approval");
    expect(seeded["project-1"]!.assistantStateSince).toBe(7_000);
  });

  it("keeps a pinned project pinned when its assistant is merely working", async () => {
    // Same rule a running worker gets: an explicit pin outranks the
    // operational fact that something is executing.
    projectState.projects = [{ ...assistantProjects[0]!, pinned: true }];

    const result = await openWithStats({ ...idle, assistantState: "working" });

    await waitFor(() => {
      expect(asProject(result.current.results[0]).section).toBe("pinned");
    });
  });

  it("still escalates a pinned project whose assistant is blocked", async () => {
    projectState.projects = [{ ...assistantProjects[0]!, pinned: true }];

    const result = await openWithStats({
      ...idle,
      assistantState: "waiting",
      assistantWaitingReason: "error",
    });

    await waitFor(() => {
      expect(asProject(result.current.results[0]).section).toBe("attention");
    });
  });

  describe("ordering", () => {
    const THREE: ProjectFixture[] = [
      {
        id: "p-a",
        name: "Alpha",
        path: "/a",
        emoji: "🌲",
        lastOpened: LAST_OPENED,
        status: "background",
      },
      {
        id: "p-b",
        name: "Bravo",
        path: "/b",
        emoji: "🌲",
        lastOpened: LAST_OPENED,
        status: "background",
      },
      {
        id: "p-c",
        name: "Charlie",
        path: "/c",
        emoji: "🌲",
        lastOpened: LAST_OPENED,
        status: "background",
      },
    ];

    async function openWithMany(stats: Record<string, (typeof projectStatsState.stats)[string]>) {
      projectState.projects = THREE;
      projectStatsState.stats = stats;
      getBulkStatsMock.mockResolvedValue(emptyBulkStats(["p-a", "p-b", "p-c"]));
      const { result } = renderHook(() => useProjectSwitcherPalette());
      act(() => {
        result.current.open();
      });
      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      return result;
    }

    it("sorts a blocked assistant above an unseen wait, with a completion outside", async () => {
      const result = await openWithMany({
        "p-a": {
          ...idle,
          unacknowledgedCompletedAgentCount: 1,
          oldestUnacknowledgedCompletionAt: 1,
        },
        "p-b": {
          ...idle,
          assistantState: "waiting",
          assistantWaitingReason: "prompt",
          assistantStateSince: LAST_OPENED + 60_000,
        },
        "p-c": { ...idle, assistantState: "waiting", assistantWaitingReason: "error" },
      });

      await waitFor(() => {
        expect(asProject(result.current.results[0]).section).toBe("attention");
      });
      expect(result.current.results.map((r) => [r.id, asProject(r).section])).toEqual([
        ["p-c", "attention"],
        ["p-b", "attention"],
        ["p-a", "other"],
      ]);
    });

    it("puts the assistant stuck longest at the top of the unseen-wait tier", async () => {
      const result = await openWithMany({
        "p-a": { ...idle, assistantState: "waiting", assistantStateSince: LAST_OPENED + 60_000 },
        "p-b": { ...idle, assistantState: "waiting", assistantStateSince: LAST_OPENED + 10_000 },
        "p-c": { ...idle, assistantState: "waiting", assistantStateSince: LAST_OPENED + 30_000 },
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      // Oldest wait first — the one nobody has come for the longest.
      expect(result.current.results.map((r) => r.id)).toEqual(["p-b", "p-c", "p-a"]);
    });

    it("keeps a project with real workers above an assistant-only one in Running", async () => {
      // Charlie is the NEWER assistant but the later name, so a build without
      // the assistant fallback would tie both at zero and sort them
      // alphabetically — the two orders differ, which is what makes this bite.
      const result = await openWithMany({
        "p-a": { ...idle, assistantState: "working", assistantStateSince: 5_000 },
        "p-b": { ...idle, activeAgentCount: 1, latestWorkingSince: 1_000 },
        "p-c": { ...idle, assistantState: "working", assistantStateSince: 9_000 },
      });

      await waitFor(() => {
        expect(result.current.results.every((r) => asProject(r).section === "running")).toBe(true);
      });
      // Worker first, then the assistant-only rows newest-active first — which
      // is only possible if the assistant supplies the ordering timestamp.
      expect(result.current.results.map((r) => r.id)).toEqual(["p-b", "p-c", "p-a"]);
    });

    it("keeps the clock on an undated worker wait rather than borrowing the assistant's", async () => {
      // A worker wait with no recorded transition is still what the tier and
      // the line name. Bravo would jump to the front on the assistant's very
      // old stamp if the clock fell through to it.
      const result = await openWithMany({
        "p-a": { ...idle, waitingAgentCount: 1, oldestWaitingSince: LAST_OPENED + 50_000 },
        "p-b": {
          ...idle,
          waitingAgentCount: 1,
          assistantState: "waiting",
          assistantWaitingReason: "error",
          assistantStateSince: 1,
        },
        "p-c": { ...idle, waitingAgentCount: 1, oldestWaitingSince: LAST_OPENED + 20_000 },
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      // Dated waits first, oldest-first; the undated one sorts last.
      expect(result.current.results.map((r) => r.id)).toEqual(["p-c", "p-a", "p-b"]);
    });

    it("orders an attention row by its worker's wait when it has both", async () => {
      // The line and the tier both resolve to the worker, so the clock must too
      // — dating the row by the assistant would sort it by a reason it never
      // states.
      const result = await openWithMany({
        "p-a": { ...idle, waitingAgentCount: 1, oldestWaitingSince: LAST_OPENED + 90_000 },
        "p-b": {
          ...idle,
          waitingAgentCount: 1,
          oldestWaitingSince: LAST_OPENED + 95_000,
          assistantState: "waiting",
          assistantStateSince: LAST_OPENED + 1,
        },
        "p-c": { ...idle, waitingAgentCount: 1, oldestWaitingSince: LAST_OPENED + 80_000 },
      });

      await waitFor(() => {
        expect(result.current.results).toHaveLength(3);
      });
      expect(result.current.results.map((r) => r.id)).toEqual(["p-c", "p-a", "p-b"]);
    });
  });

  it("leaves the current project in its own band whatever its assistant is doing", async () => {
    projectState.currentProject = { id: "project-1" };

    const result = await openWithStats({
      ...idle,
      assistantState: "waiting",
      assistantWaitingReason: "error",
    });

    await waitFor(() => {
      expect(asProject(result.current.results[0]).section).toBe("current");
    });
  });
});

describe("useProjectSwitcherPalette window presence (#12597)", () => {
  const presenceProjects: ProjectFixture[] = [
    {
      id: "here",
      name: "Here",
      path: "/repo/here",
      emoji: "🌲",
      lastOpened: 300,
      frecencyScore: 3.0,
      status: "active",
    },
    {
      id: "elsewhere",
      name: "Elsewhere",
      path: "/repo/elsewhere",
      emoji: "🌲",
      lastOpened: 200,
      frecencyScore: 3.0,
      status: "background",
    },
    {
      id: "cached-here",
      name: "Cached here",
      path: "/repo/cached-here",
      emoji: "🌲",
      lastOpened: 100,
      frecencyScore: 3.0,
      status: "background",
    },
  ];

  const snapshot = (
    otherWindows: ProjectPresenceSnapshot["otherWindows"],
    thisWindow: ProjectPresenceSnapshot["thisWindow"] = []
  ): ProjectPresenceSnapshot => ({ thisWindow, otherWindows });

  let savedProjects: typeof projectState.projects;

  beforeEach(() => {
    savedProjects = projectState.projects;
    projectState.projects = presenceProjects;
    vi.clearAllMocks();
    presenceListeners.clear();
    projectState.currentProject = { id: "here" };
    projectStatsState.stats = {};
    getBulkStatsMock.mockResolvedValue(emptyBulkStats(presenceProjects.map((p) => p.id)));
    getPresenceSnapshotMock.mockImplementation(() => Promise.resolve(snapshot([])));
    setStatsMock.mockImplementation((stats: typeof projectStatsState.stats) => {
      projectStatsState.stats = stats;
    });
    usePaletteStore.setState({ activePaletteId: null });
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: {} });
  });

  afterEach(() => {
    projectState.projects = savedProjects;
  });

  function rowFor(
    result: { current: ReturnType<typeof useProjectSwitcherPalette> },
    id: string
  ): ProjectSwitcherProjectRow {
    return asProject(result.current.results.find((row) => row.id === id));
  }

  function emitPresenceChanged(): void {
    act(() => {
      for (const listener of [...presenceListeners]) listener();
    });
  }

  it("asks nothing and listens to nothing while the palette is closed", () => {
    renderHook(() => useProjectSwitcherPalette());

    expect(getPresenceSnapshotMock).not.toHaveBeenCalled();
    expect(presenceListeners.size).toBe(0);
  });

  it("marks a project another window owns, and leaves isActive local", async () => {
    getPresenceSnapshotMock.mockImplementation(() =>
      Promise.resolve(
        snapshot(
          [{ projectId: "elsewhere", windowId: 2, state: "foreground" }],
          [
            { projectId: "here", windowId: 1, state: "foreground" },
            { projectId: "cached-here", windowId: 1, state: "cached" },
          ]
        )
      )
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });

    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
    });
    expect(rowFor(result, "elsewhere").isActive).toBe(false);
    expect(rowFor(result, "elsewhere").isOpenInThisWindow).toBe(false);

    expect(rowFor(result, "here").isActive).toBe(true);
    expect(rowFor(result, "here").openInOtherWindow).toBeUndefined();
    expect(rowFor(result, "here").isOpenInThisWindow).toBe(true);
    expect(rowFor(result, "here").isCachedInThisWindow).toBe(false);

    expect(rowFor(result, "cached-here").openInOtherWindow).toBeUndefined();
    expect(rowFor(result, "cached-here").isOpenInThisWindow).toBe(true);
    expect(rowFor(result, "cached-here").isCachedInThisWindow).toBe(true);
  });

  it("follows a project this window holds from cached to in front (#13274)", async () => {
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([], [{ projectId: "elsewhere", windowId: 1, state: "cached" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(rowFor(result, "elsewhere").isCachedInThisWindow).toBe(true);
    });

    // Same project, same window: only its state changed.
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([], [{ projectId: "elsewhere", windowId: 1, state: "activating" }]))
    );
    emitPresenceChanged();

    await waitFor(() => {
      expect(rowFor(result, "elsewhere").isCachedInThisWindow).toBe(false);
    });
    expect(rowFor(result, "elsewhere").isOpenInThisWindow).toBe(true);
  });

  it("never marks the current project as open elsewhere, whatever main says", async () => {
    // A legacy fleet can hold the project twice. Where you are is still here.
    getPresenceSnapshotMock.mockImplementation(() =>
      Promise.resolve(snapshot([{ projectId: "here", windowId: 2, state: "cached" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });

    await waitFor(() => {
      expect(getPresenceSnapshotMock).toHaveBeenCalled();
    });
    await act(async () => {});
    expect(rowFor(result, "here").openInOtherWindow).toBeUndefined();
    expect(rowFor(result, "here").isActive).toBe(true);
  });

  it("re-reads on a change event while open", async () => {
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([{ projectId: "elsewhere", windowId: 2, state: "cached" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("cached");
    });

    // The owning window closed.
    getPresenceSnapshotMock.mockImplementationOnce(() => Promise.resolve(snapshot([])));
    emitPresenceChanged();

    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBeUndefined();
    });
    expect(getPresenceSnapshotMock).toHaveBeenCalledTimes(2);
  });

  it("subscribes before the first read, so a change mid-request still gets its own read", () => {
    const { result } = renderHook(() => useProjectSwitcherPalette());
    getPresenceSnapshotMock.mockImplementationOnce(() => {
      // The listener must already be there when the first request goes out.
      expect(presenceListeners.size).toBe(1);
      return Promise.resolve(snapshot([]));
    });
    act(() => {
      result.current.open();
    });

    expect(getPresenceSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it("lets only the newest read land when an older one resolves last", async () => {
    let resolveFirst: (value: ProjectPresenceSnapshot) => void = () => {};
    getPresenceSnapshotMock.mockImplementationOnce(
      () =>
        new Promise<ProjectPresenceSnapshot>((resolve) => {
          resolveFirst = resolve;
        })
    );
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([{ projectId: "elsewhere", windowId: 2, state: "foreground" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    emitPresenceChanged();

    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
    });

    // The first read saw the world before the change; it must not put it back.
    await act(async () => {
      resolveFirst(snapshot([]));
    });
    expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
  });

  it("stops listening on close and starts the next session unmarked", async () => {
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([{ projectId: "elsewhere", windowId: 2, state: "foreground" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
    });

    act(() => {
      result.current.close();
    });
    expect(presenceListeners.size).toBe(0);

    // The reopen's own read hasn't landed yet: nothing from the last session
    // may show in the meantime.
    getPresenceSnapshotMock.mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(result.current.results.length).toBeGreaterThan(0);
    });
    expect(rowFor(result, "elsewhere").openInOtherWindow).toBeUndefined();
    expect(getPresenceSnapshotMock).toHaveBeenCalledTimes(2);
  });

  it("drops a response that lands after the palette closed", async () => {
    let resolveFirst: (value: ProjectPresenceSnapshot) => void = () => {};
    getPresenceSnapshotMock.mockImplementationOnce(
      () =>
        new Promise<ProjectPresenceSnapshot>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    act(() => {
      result.current.close();
    });
    getPresenceSnapshotMock.mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(result.current.results.length).toBeGreaterThan(0);
    });

    // The first session's read describes a world the second never asked about.
    await act(async () => {
      resolveFirst(snapshot([{ projectId: "elsewhere", windowId: 2, state: "foreground" }]));
    });
    expect(rowFor(result, "elsewhere").openInOtherWindow).toBeUndefined();
  });

  it("rebuilds nothing for an answer that changes nothing", async () => {
    const owned = snapshot([{ projectId: "elsewhere", windowId: 2, state: "cached" }]);
    getPresenceSnapshotMock.mockImplementation(() => Promise.resolve(owned));
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("cached");
    });
    // Let the open-time stats seed and the layout freeze it resolves settle
    // first — those rebuild the rows on their own.
    await waitFor(() => {
      expect(setStatsMock).toHaveBeenCalled();
    });
    await act(async () => {});
    await act(async () => {});
    const before = result.current.results;

    // Same owners under a fresh object: every rebuild re-runs the list's
    // scroll-into-view, so a no-op answer must not cause one.
    getPresenceSnapshotMock.mockImplementation(() =>
      Promise.resolve(snapshot([{ projectId: "elsewhere", windowId: 2, state: "cached" }]))
    );
    emitPresenceChanged();
    await act(async () => {});

    expect(getPresenceSnapshotMock).toHaveBeenCalledTimes(2);
    expect(result.current.results).toBe(before);
  });

  it("clears the labels when a later read fails", async () => {
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([{ projectId: "elsewhere", windowId: 2, state: "foreground" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
    });

    // Something moved and the re-read failed: what the row says may be wrong.
    getPresenceSnapshotMock.mockImplementationOnce(() => Promise.reject(new Error("gone")));
    emitPresenceChanged();

    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBeUndefined();
    });
  });

  it("never lets an older failure clear a newer answer", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    getPresenceSnapshotMock.mockImplementationOnce(
      () =>
        new Promise<ProjectPresenceSnapshot>((_resolve, reject) => {
          rejectFirst = reject;
        })
    );
    getPresenceSnapshotMock.mockImplementationOnce(() =>
      Promise.resolve(snapshot([{ projectId: "elsewhere", windowId: 2, state: "foreground" }]))
    );
    const { result } = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      result.current.open();
    });
    emitPresenceChanged();
    await waitFor(() => {
      expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
    });

    await act(async () => {
      rejectFirst(new Error("late"));
    });
    expect(rowFor(result, "elsewhere").openInOtherWindow).toBe("foreground");
  });
});

describe("useProjectSwitcherPalette project groups and archive", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projectState.currentProject = null;
    projectStatsState.stats = {};
    setStatsMock.mockImplementation((stats: typeof projectStatsState.stats) => {
      projectStatsState.stats = stats;
    });
    usePaletteStore.setState({ activePaletteId: null });
    usePreferencesStore.setState({
      projectSwitcherCollapsedBands: {},
      projectSwitcherOtherSortMode: DEFAULT_OTHER_PROJECTS_SORT_MODE,
    });
    groupsState.groups = [];
    useProjectGroupsStore.setState({ groups: [], dialog: null });
  });

  const base = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    path: `/repo/${id}`,
    emoji: "🌲",
    lastOpened: 100,
    frecencyScore: 3.0,
    status: "closed" as ProjectStatus,
    ...extra,
  });
  const group = (id: string, position: number, extra: Record<string, unknown> = {}) => ({
    id,
    name: id.toUpperCase(),
    position,
    sortMode: "alphabetical" as const,
    createdAt: position,
    ...extra,
  });
  const seedGroups = (groups: ReturnType<typeof group>[]) => {
    groupsState.groups = groups;
    useProjectGroupsStore.setState({ groups });
  };

  async function openWith(projects: ReturnType<typeof base>[]) {
    projectState.projects = projects;
    projectState.currentProject = projects.find((p) => p.status === "active") ?? null;
    answerBulkStatsLikeTheStore({ zeroFillRequested: true });
    const rendered = renderHook(() => useProjectSwitcherPalette());
    act(() => {
      rendered.result.current.open("modal");
    });
    await waitFor(() => {
      expect(rendered.result.current.browseBands.length).toBeGreaterThan(0);
    });
    return rendered;
  }

  const bandKeys = (result: { current: ReturnType<typeof useProjectSwitcherPalette> }) =>
    result.current.browseBands.map((band) => band.key);
  const sectionOf = (
    result: { current: ReturnType<typeof useProjectSwitcherPalette> },
    id: string
  ) => result.current.results.map(asProject).find((p) => p.id === id)?.section;

  it("bands grouped projects between Snoozed and Other, in the groups' own order", async () => {
    seedGroups([group("b", 1), group("a", 0)]);
    projectStatsState.stats = {};
    const { result } = await openWith([
      base("loose"),
      base("a1", { groupId: "a" }),
      base("b1", { groupId: "b" }),
    ]);
    expect(bandKeys(result)).toEqual(["group:a", "group:b", "other"]);
    expect(result.current.browseBands[0]!.label).toBe("A");
    expect(result.current.browseBands[0]!.group?.id).toBe("a");
  });

  it("keeps a running member in its group but lifts one that asks for input", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {
      busy: { activeAgentCount: 2, waitingAgentCount: 0, processCount: 0 },
      asking: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
    };
    const { result } = await openWith([
      base("busy", { groupId: "a" }),
      base("asking", { groupId: "a" }),
    ]);
    expect(sectionOf(result, "busy")).toBe("group:a");
    expect(sectionOf(result, "asking")).toBe("attention");
    const band = result.current.browseBands.find((b) => b.key === "group:a")!;
    expect(band.activeAgentCount).toBe(2);
    expect(band.liftedCount).toBe(1);
  });

  it("lets archive outrank a pin and a group, but not running agents", async () => {
    seedGroups([group("a", 0)]);
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: { archived: false } });
    projectStatsState.stats = {
      live: { activeAgentCount: 1, waitingAgentCount: 0, processCount: 0 },
    };
    const { result } = await openWith([
      base("pinnedAway", { pinned: true, archivedAt: 5 }),
      base("groupedAway", { groupId: "a", archivedAt: 5 }),
      base("live", { archivedAt: 5 }),
    ]);
    expect(sectionOf(result, "pinnedAway")).toBe("archived");
    expect(sectionOf(result, "groupedAway")).toBe("archived");
    expect(sectionOf(result, "live")).toBe("running");
    // Filed away, not lifted: an archived member doesn't count as "shown above".
    expect(result.current.browseBands.find((b) => b.key === "group:a")!.liftedCount ?? 0).toBe(0);
  });

  it("folds Archived by default and keeps its header and count", async () => {
    projectStatsState.stats = {};
    const { result } = await openWith([base("kept"), base("away", { archivedAt: 5 })]);
    const archived = result.current.browseBands.find((b) => b.key === "archived")!;
    expect(archived).toMatchObject({ collapsed: true, itemCount: 1 });
    expect(result.current.results.map((r) => r.id)).toEqual(["kept"]);
  });

  it("gives a group with nothing in it a band of its own", async () => {
    seedGroups([group("empty", 0), group("lifted", 1)]);
    projectStatsState.stats = {};
    const { result } = await openWith([
      base("here", { status: "active" }),
      base("star", { pinned: true, groupId: "lifted" }),
      base("loose"),
    ]);
    expect(bandKeys(result)).toEqual(["current", "pinned", "group:empty", "group:lifted", "other"]);
    expect(result.current.browseBands.find((b) => b.key === "group:empty")).toMatchObject({
      itemCount: 0,
      liftedCount: 0,
    });
    expect(result.current.browseBands.find((b) => b.key === "group:lifted")).toMatchObject({
      itemCount: 0,
      liftedCount: 1,
    });
  });

  describe("current project in a group (#18437)", () => {
    const selectedId = (result: { current: ReturnType<typeof useProjectSwitcherPalette> }) =>
      result.current.results[result.current.selectedIndex]?.id;

    const fixture = () => [
      base("current", { status: "active", groupId: "site", lastOpened: 900 }),
      base("sib-waiting", { groupId: "site", lastOpened: 100 }),
      base("sib-unread", { groupId: "site", lastOpened: 100 }),
      base("sib-pinned", { groupId: "site", pinned: true, lastOpened: 100 }),
      base("asking", { lastOpened: 50 }),
      base("unread-out", { groupId: "first", lastOpened: 10 }),
      base("previous", { lastOpened: 800 }),
    ];
    const statsFor = () => ({
      "sib-waiting": { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      "sib-unread": {
        activeAgentCount: 0,
        waitingAgentCount: 0,
        processCount: 0,
        completedAgentCount: 2,
        unacknowledgedCompletedAgentCount: 2,
      },
      asking: { activeAgentCount: 0, waitingAgentCount: 1, blockedAgentCount: 1, processCount: 0 },
      "unread-out": {
        activeAgentCount: 0,
        waitingAgentCount: 0,
        processCount: 0,
        completedAgentCount: 1,
        unacknowledgedCompletedAgentCount: 1,
      },
    });

    it.each(["modal", "dropdown"] as const)(
      "draws the group first and preselects the previous project in %s",
      async (mode) => {
        seedGroups([group("first", 0), group("site", 1)]);
        projectStatsState.stats = statsFor();
        projectState.projects = fixture();
        projectState.currentProject = { id: "current" };
        answerBulkStatsLikeTheStore({ zeroFillRequested: true });
        const { result } = renderHook(() => useProjectSwitcherPalette());
        act(() => {
          result.current.open(mode);
        });
        await waitFor(() => {
          expect(result.current.results).toHaveLength(7);
        });

        expect(result.current.results.map((r) => [r.id, asProject(r).section])).toEqual([
          ["current", "group:site"],
          ["sib-pinned", "group:site"],
          ["sib-unread", "group:site"],
          ["sib-waiting", "group:site"],
          ["asking", "attention"],
          ["unread-out", "group:first"],
          ["previous", "other"],
        ]);
        expect(bandKeys(result)).toEqual(["group:site", "attention", "group:first", "other"]);
        expect(asProject(result.current.results[0]).isActive).toBe(true);
        // Not the first row elsewhere: the one opened most recently.
        expect(selectedId(result)).toBe("previous");
      }
    );

    it("skips folded and missing rows when preselecting, newest first", async () => {
      seedGroups([group("site", 0)]);
      usePreferencesStore.setState({ projectSwitcherCollapsedBands: { pinned: true } });
      const { result } = await openWith([
        base("current", { status: "active", lastOpened: 1_000 }),
        base("gone", { status: "missing", lastOpened: 990 }),
        base("folded", { pinned: true, lastOpened: 980 }),
        // Drawn first (most used), so a first-row pick would land here.
        base("older", { lastOpened: 200, frecencyScore: 9 }),
        base("newer", { lastOpened: 300 }),
      ]);
      expect(result.current.results.map((r) => r.id).indexOf("older")).toBeLessThan(
        result.current.results.map((r) => r.id).indexOf("newer")
      );
      expect(selectedId(result)).toBe("newer");
    });

    it("preselects a sibling when it is the project opened last", async () => {
      seedGroups([group("site", 0)]);
      const { result } = await openWith([
        base("current", { status: "active", groupId: "site", lastOpened: 900 }),
        base("a-sib", { groupId: "site", lastOpened: 100 }),
        base("b-sib", { groupId: "site", lastOpened: 800 }),
        base("loose", { lastOpened: 500 }),
      ]);
      expect(result.current.results.map((r) => r.id)).toEqual([
        "current",
        "a-sib",
        "b-sib",
        "loose",
      ]);
      expect(selectedId(result)).toBe("b-sib");
    });

    it("unfolds the current group on open and leaves other folds alone", async () => {
      seedGroups([group("site", 0), group("away", 1)]);
      usePreferencesStore.setState({
        projectSwitcherCollapsedBands: { "group:site": true, "group:away": true },
      });
      projectStatsState.stats = {
        "sib-waiting": { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      const { result } = await openWith([
        base("current", { status: "active", groupId: "site", lastOpened: 900 }),
        base("sib-waiting", { groupId: "site", lastOpened: 800 }),
        base("away-newest", { groupId: "away", lastOpened: 850 }),
        base("loose", { lastOpened: 100 }),
      ]);
      await waitFor(() => {
        expect(result.current.browseBands.find((b) => b.key === "group:site")?.collapsed).toBe(
          false
        );
      });
      expect(result.current.browseBands.find((b) => b.key === "group:away")?.collapsed).toBe(true);
      expect(result.current.results.map((r) => r.id)).toEqual(["current", "sib-waiting", "loose"]);
      // The newest project sits in a folded band, so the pick is the newest visible one.
      expect(selectedId(result)).toBe("sib-waiting");
      const saved = usePreferencesStore.getState().projectSwitcherCollapsedBands;
      expect(saved["group:site"]).toBe(false);
      expect(saved["group:away"]).toBe(true);
    });

    it("moves both groups' members when the current project is refiled while open", async () => {
      seedGroups([group("old", 0), group("new", 1)]);
      // Folded while it was someone else's group: becoming current unfolds it.
      usePreferencesStore.setState({ projectSwitcherCollapsedBands: { "group:new": true } });
      projectStatsState.stats = {
        "old-waiting": { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
      };
      const current = base("current", { status: "active", groupId: "old", lastOpened: 900 });
      const rest = [
        base("old-waiting", { groupId: "old", lastOpened: 100 }),
        base("new-pinned", { groupId: "new", pinned: true, lastOpened: 100 }),
        base("loose", { lastOpened: 100 }),
      ];
      const { result, rerender } = await openWith([current, ...rest]);
      expect(sectionOf(result, "old-waiting")).toBe("group:old");
      expect(sectionOf(result, "new-pinned")).toBe("pinned");

      act(() => {
        projectState.projects = [
          base("current", { status: "active", groupId: "new", lastOpened: 900 }),
          ...rest,
        ];
        rerender();
      });
      await waitFor(() => {
        expect(sectionOf(result, "current")).toBe("group:new");
      });
      expect(result.current.results.map((r) => [r.id, asProject(r).section])).toEqual([
        ["current", "group:new"],
        ["new-pinned", "group:new"],
        ["old-waiting", "attention"],
        ["loose", "other"],
      ]);
      expect(usePreferencesStore.getState().projectSwitcherCollapsedBands["group:new"]).toBe(false);
    });

    it("falls back to the first switchable row when nothing has been opened", async () => {
      const { result } = await openWith([
        base("current", { status: "active", lastOpened: 0 }),
        base("b-never", { lastOpened: 0 }),
        base("a-never", { lastOpened: 0 }),
      ]);
      expect(result.current.results[0]!.id).toBe("current");
      expect(selectedId(result)).toBe(result.current.results[1]!.id);
      // The same fallback once a query is cleared.
      act(() => {
        result.current.setQuery("never");
      });
      act(() => {
        result.current.setQuery("");
      });
      await waitFor(() => {
        expect(selectedId(result)).toBe(result.current.results[1]!.id);
      });
    });

    it("lands on the previous project again once a query is cleared", async () => {
      seedGroups([group("site", 0)]);
      const { result } = await openWith([
        base("current", { status: "active", groupId: "site", lastOpened: 900 }),
        base("sib", { groupId: "site", lastOpened: 100 }),
        base("previous", { lastOpened: 800 }),
      ]);
      expect(selectedId(result)).toBe("previous");
      act(() => {
        result.current.setQuery("sib");
      });
      await waitFor(() => {
        expect(selectedId(result)).toBe("sib");
      });
      act(() => {
        result.current.setQuery("");
      });
      await waitFor(() => {
        expect(selectedId(result)).toBe("previous");
      });
    });
  });

  it("reads a project naming a deleted group as ungrouped", async () => {
    projectStatsState.stats = {};
    const { result } = await openWith([base("orphan", { groupId: "gone" })]);
    expect(sectionOf(result, "orphan")).toBe("other");
    expect(asProject(result.current.results[0]).groupId).toBeUndefined();
  });

  it("orders a group by its own sort mode, independent of Other's", async () => {
    seedGroups([group("a", 0, { sortMode: "alphabetical" })]);
    usePreferencesStore.setState({ projectSwitcherOtherSortMode: "mostUsed" });
    projectStatsState.stats = {};
    const { result } = await openWith([
      base("zeta", { groupId: "a", frecencyScore: 9 }),
      base("alpha", { groupId: "a", frecencyScore: 1 }),
      base("loud", { frecencyScore: 9 }),
      base("quiet", { frecencyScore: 1 }),
    ]);
    expect(result.current.results.map((r) => r.id)).toEqual(["alpha", "zeta", "loud", "quiet"]);
  });

  it("moves a row the user refiles while the palette is open, and nothing else", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {};
    const one = base("one", { frecencyScore: 9 });
    const three = base("three", { frecencyScore: 1 });
    const { result, rerender } = await openWith([one, base("two", { frecencyScore: 5 }), three]);
    expect(result.current.results.map((r) => r.id)).toEqual(["one", "two", "three"]);

    act(() => {
      projectState.projects = [one, base("two", { frecencyScore: 5, groupId: "a" }), three];
      rerender();
    });
    await waitFor(() => {
      expect(sectionOf(result, "two")).toBe("group:a");
    });
    expect(result.current.results.map((r) => r.id)).toEqual(["two", "one", "three"]);
  });

  it("keeps a refiled row's slot when its band doesn't change", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {
      first: { activeAgentCount: 0, waitingAgentCount: 2, processCount: 0 },
      second: { activeAgentCount: 0, waitingAgentCount: 1, processCount: 0 },
    };
    const { result, rerender } = await openWith([base("first"), base("second")]);
    expect(result.current.results.map((r) => r.id)).toEqual(["first", "second"]);

    // Still asking for input, so still in Needs attention: filing it under a
    // group must not drop the most urgent row to the bottom of its band.
    act(() => {
      projectState.projects = [base("first", { groupId: "a" }), base("second")];
      rerender();
    });
    await waitFor(() => {
      expect(asProject(result.current.results[0]).groupId).toBe("a");
    });
    expect(result.current.results.map((r) => r.id)).toEqual(["first", "second"]);
    expect(sectionOf(result, "first")).toBe("attention");
  });

  it("seats an archived running project in Running by its own order", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {
      busy: { activeAgentCount: 5, waitingAgentCount: 0, processCount: 0 },
      light: { activeAgentCount: 1, waitingAgentCount: 0, processCount: 0 },
    };
    const { result, rerender } = await openWith([base("busy", { groupId: "a" }), base("light")]);
    expect(sectionOf(result, "busy")).toBe("group:a");
    expect(sectionOf(result, "light")).toBe("running");

    act(() => {
      projectState.projects = [base("busy", { groupId: "a", archivedAt: 5 }), base("light")];
      rerender();
    });
    await waitFor(() => {
      expect(sectionOf(result, "busy")).toBe("running");
    });
    // Most work first, not appended below the lighter row.
    expect(result.current.results.map((r) => r.id).slice(0, 2)).toEqual(["busy", "light"]);
  });

  it("re-bands a deleted group's members while the palette is open", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {};
    const { result, rerender } = await openWith([base("member", { groupId: "a" }), base("x")]);
    expect(sectionOf(result, "member")).toBe("group:a");

    act(() => {
      useProjectGroupsStore.setState({ groups: [] });
      rerender();
    });
    await waitFor(() => {
      expect(sectionOf(result, "member")).toBe("other");
    });
    expect(bandKeys(result)).toEqual(["other"]);
  });

  it("doesn't count an unavailable member as shown above", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {};
    const { result } = await openWith([
      base("gone", { groupId: "a", status: "missing" }),
      base("x"),
    ]);
    expect(sectionOf(result, "gone")).toBe("unavailable");
    expect(result.current.browseBands.find((b) => b.key === "group:a")!.liftedCount ?? 0).toBe(0);
  });

  it("counts a working assistant on its group's band apart from agents", async () => {
    seedGroups([group("a", 0)]);
    projectStatsState.stats = {
      quiet: {
        activeAgentCount: 0,
        waitingAgentCount: 0,
        processCount: 0,
        assistantState: "working",
      },
      busy: { activeAgentCount: 2, waitingAgentCount: 0, processCount: 0 },
    };
    const { result } = await openWith([
      base("quiet", { groupId: "a" }),
      base("busy", { groupId: "a" }),
    ]);
    const band = result.current.browseBands.find((b) => b.key === "group:a")!;
    expect(band.activeAgentCount).toBe(2);
    expect(band.workingAssistantCount).toBe(1);
    // The assistant-only project stays in its group rather than lifting out.
    expect(sectionOf(result, "quiet")).toBe("group:a");
  });

  it("reorders bands live when the groups are reordered", async () => {
    seedGroups([group("a", 0), group("b", 1)]);
    projectStatsState.stats = {};
    const { result, rerender } = await openWith([
      base("a1", { groupId: "a" }),
      base("b1", { groupId: "b" }),
    ]);
    expect(bandKeys(result)).toEqual(["group:a", "group:b"]);
    act(() => {
      useProjectGroupsStore.setState({ groups: [group("b", 0), group("a", 1)] });
      rerender();
    });
    expect(bandKeys(result)).toEqual(["group:b", "group:a"]);
    expect(result.current.results.map((r) => r.id)).toEqual(["b1", "a1"]);
  });
});
