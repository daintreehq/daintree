// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import type { Project, Scratch } from "@shared/types";

const getViewWorkspaceId = vi.fn<() => string | null>(() => null);

interface ProjectSliceShape {
  projects: Project[];
  currentProject: Project | null;
}
interface ScratchSliceShape {
  scratches: Scratch[];
  currentScratch: Scratch | null;
}

let projectSlice: ProjectSliceShape = { projects: [], currentProject: null };
let scratchSlice: ScratchSliceShape = { scratches: [], currentScratch: null };

vi.mock("@/store/projectStore", () => ({
  useProjectStore: Object.assign(
    (selector: (state: ProjectSliceShape) => unknown) => selector(projectSlice),
    { getState: () => projectSlice }
  ),
}));
vi.mock("@/store/scratchStore", () => ({
  useScratchStore: Object.assign(
    (selector: (state: ScratchSliceShape) => unknown) => selector(scratchSlice),
    { getState: () => scratchSlice }
  ),
}));
vi.mock("@/store/viewWorkspaceId", () => ({
  getViewWorkspaceId: () => getViewWorkspaceId(),
}));

const { useWorkspaceRoot, useHasSidebar, getWorkspaceRoot } = await import("../useWorkspaceRoot");

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    path: "/repos/daintree",
    name: "Daintree",
    emoji: "🌳",
    lastOpened: 0,
    ...overrides,
  };
}

function makeScratch(overrides: Partial<Scratch> = {}): Scratch {
  return {
    id: "scratch-1",
    path: "/userData/scratches/scratch-1",
    name: "Quick test",
    createdAt: 0,
    lastOpened: 0,
    ...overrides,
  };
}

beforeEach(() => {
  projectSlice = { projects: [], currentProject: null };
  scratchSlice = { scratches: [], currentScratch: null };
  getViewWorkspaceId.mockReturnValue(null);
});

describe("useWorkspaceRoot", () => {
  it("returns null only when the view owns no workspace at all", () => {
    // This is the one case that must still leave the sidebar unmounted (#5023).
    const { result } = renderHook(() => useWorkspaceRoot());
    expect(result.current).toBeNull();
  });

  it("resolves a scratch, which currentProject alone could never see (#11499)", () => {
    // `isGitBacked: false` is the load-bearing half. `isGitBackedProject(null)`
    // answers true — absence of the discriminator means "legacy git project" —
    // so routing a scratch through it would hand the sidebar the worktree list
    // for a workspace that has no worktrees.
    const scratch = makeScratch();
    scratchSlice = { scratches: [scratch], currentScratch: scratch };

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current).toEqual({
      kind: "scratch",
      id: "scratch-1",
      path: "/userData/scratches/scratch-1",
      name: "Quick test",
      isGitBacked: false,
    });
  });

  it("treats a project with no gitBacked discriminator as git-backed", () => {
    projectSlice = { projects: [], currentProject: makeProject() };

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current?.kind).toBe("project");
    expect(result.current?.isGitBacked).toBe(true);
  });

  it("reports a folder opened without git as not git-backed (#11405)", () => {
    projectSlice = { projects: [], currentProject: makeProject({ gitBacked: false }) };

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current?.isGitBacked).toBe(false);
  });

  it("names the view's own workspace, not whichever one was switched to last", () => {
    // currentProject/currentScratch are broadcast to every view, cached ones
    // included, so a second window switching workspaces repoints them here too.
    // The seeded id is what keeps this view pointing at its own folder.
    const own = makeProject({ id: "proj-own", path: "/repos/own", name: "Own" });
    const elsewhere = makeProject({ id: "proj-other", path: "/repos/other", name: "Other" });
    projectSlice = { projects: [own, elsewhere], currentProject: elsewhere };
    getViewWorkspaceId.mockReturnValue("proj-own");

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current?.id).toBe("proj-own");
    expect(result.current?.path).toBe("/repos/own");
  });

  it("resolves a scratch by seeded id even while a project is globally current", () => {
    const scratch = makeScratch({ id: "scratch-own" });
    projectSlice = { projects: [makeProject()], currentProject: makeProject() };
    scratchSlice = { scratches: [scratch], currentScratch: null };
    getViewWorkspaceId.mockReturnValue("scratch-own");

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current?.kind).toBe("scratch");
    expect(result.current?.id).toBe("scratch-own");
  });

  it("prefers the project when an id somehow matches both collections", () => {
    // Mirrors resolveViewWorkspace and main's project-before-scratch order, so
    // the two sides can never pick different folders for the same id.
    const shared = makeProject({ id: "dup" });
    projectSlice = { projects: [shared], currentProject: null };
    scratchSlice = { scratches: [makeScratch({ id: "dup" })], currentScratch: null };
    getViewWorkspaceId.mockReturnValue("dup");

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current?.kind).toBe("project");
  });

  it("stops resolving a project once it is closed, so the welcome screen keeps no sidebar (#5023)", () => {
    // Closing the active project leaves its row in `projects` — the switcher's
    // reopen entry depends on it — and this view keeps its seeded id, so the
    // only thing separating "open" from "closed" here is `status`. Asserted as
    // a before/after on one and the same row: with everything else identical,
    // flipping the status is what has to change the answer.
    const project = makeProject({ id: "proj-closed", status: "active" });
    projectSlice = { projects: [project], currentProject: null };
    getViewWorkspaceId.mockReturnValue("proj-closed");

    const whileOpen = renderHook(() => useWorkspaceRoot());
    expect(whileOpen.result.current).not.toBeNull();

    projectSlice = { projects: [{ ...project, status: "closed" }], currentProject: null };

    const afterClose = renderHook(() => useWorkspaceRoot());
    expect(afterClose.result.current).toBeNull();
  });

  it("keeps resolving a project whose row carries a non-closed status", () => {
    // `background` is a live project displayed in another window; only `closed`
    // unmounts the sidebar, so a blanket status check would blank this view.
    projectSlice = {
      projects: [makeProject({ id: "proj-bg", status: "background" })],
      currentProject: null,
    };
    getViewWorkspaceId.mockReturnValue("proj-bg");

    const { result } = renderHook(() => useWorkspaceRoot());

    expect(result.current?.id).toBe("proj-bg");
  });
});

describe("useHasSidebar", () => {
  const hasSidebar = () => renderHook(() => useHasSidebar()).result.current;

  it("has none with no workspace", () => {
    expect(hasSidebar()).toBe(false);
  });

  it("has one for a ready project and for a scratch", () => {
    projectSlice = { projects: [], currentProject: makeProject() };
    expect(hasSidebar()).toBe(true);

    projectSlice = { projects: [], currentProject: null };
    scratchSlice = { scratches: [], currentScratch: makeScratch() };
    expect(hasSidebar()).toBe(true);
  });

  it.each(["cloning", "failed", "cancelled"] as const)(
    "has none while the project's clone is %s, though the workspace resolves (#18532)",
    (cloneState) => {
      projectSlice = {
        projects: [],
        currentProject: makeProject({ cloneState }),
      };

      expect(hasSidebar()).toBe(false);
      expect(renderHook(() => useWorkspaceRoot()).result.current).not.toBeNull();
    }
  );

  it("answers for the view's own project, not one cloning in another window", () => {
    const own = makeProject({ id: "proj-own" });
    const cloning = makeProject({ id: "proj-cloning", cloneState: "cloning" });
    getViewWorkspaceId.mockReturnValue("proj-own");
    projectSlice = { projects: [own, cloning], currentProject: cloning };
    expect(hasSidebar()).toBe(true);

    getViewWorkspaceId.mockReturnValue("proj-cloning");
    projectSlice = { projects: [own, cloning], currentProject: own };
    expect(hasSidebar()).toBe(false);
  });
});

describe("useHasSidebar between the checkout and the reload", () => {
  it("has none while the canvas's copy of the project still shows the clone", () => {
    const cloning = makeProject({ cloneState: "cloning" });
    getViewWorkspaceId.mockReturnValue(cloning.id);
    projectSlice = { projects: [makeProject()], currentProject: cloning };

    expect(renderHook(() => useHasSidebar()).result.current).toBe(false);
  });
});

describe("getWorkspaceRoot", () => {
  it("answers exactly what the hook does for the same stores", () => {
    const own = makeProject({ id: "proj-own", gitBacked: false });
    const scratch = makeScratch({ id: "scratch-own" });
    const cases: Array<() => void> = [
      () => {},
      () => {
        projectSlice = { projects: [own, makeProject()], currentProject: makeProject() };
        getViewWorkspaceId.mockReturnValue("proj-own");
      },
      () => {
        projectSlice = { projects: [makeProject()], currentProject: makeProject() };
        scratchSlice = { scratches: [scratch], currentScratch: null };
        getViewWorkspaceId.mockReturnValue("scratch-own");
      },
      () => {
        projectSlice = { projects: [{ ...own, status: "closed" }], currentProject: null };
        getViewWorkspaceId.mockReturnValue("proj-own");
      },
    ];
    for (const seed of cases) {
      seed();
      const { result } = renderHook(() => useWorkspaceRoot());
      expect(getWorkspaceRoot()).toEqual(result.current);
    }
  });
});
