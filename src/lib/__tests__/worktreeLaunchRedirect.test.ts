import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ notify: vi.fn(), panelCount: 0 }));

vi.mock("@/lib/notify", () => ({ notify: h.notify }));
vi.mock("@/store/slices/panelRegistry/panelCount", () => ({
  countPanelLimitUsage: () => h.panelCount,
}));

import { createWorktreeStore, setCurrentViewStore } from "@/store/createWorktreeStore";
import { useWorktreeSelectionStore, type DeletedWorktree } from "@/store/worktreeStore";
import { usePanelLimitStore } from "@/store/panelLimitStore";
import { followLaunchRedirect, redirectFromDeletedWorktree } from "../worktreeLaunchRedirect";
import { redirectLaunchFromDeletedWorktree } from "@/store/storeAccessors";

const originalSelectWorktree = useWorktreeSelectionStore.getState().selectWorktree;
const selectWorktree = vi.fn();

const ghost: DeletedWorktree = {
  id: "wt-gone",
  title: "feature/login",
  path: "/repo/feature-login",
  deletedAt: 1000,
  expiresAt: null,
  holdReason: null,
  pinnedBeforeWorktreeId: null,
};

function installView(
  worktrees: Array<{ id: string; isMainWorktree?: boolean }>,
  state: { isInitialized?: boolean; isLoading?: boolean } = {}
) {
  const view = createWorktreeStore();
  view.setState({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the redirect reads
    worktrees: new Map(
      worktrees.map((w) => [w.id, { ...w, name: w.id, branch: w.id, path: `/repo/${w.id}` }])
    ) as never,
    isInitialized: state.isInitialized ?? true,
    isLoading: state.isLoading ?? false,
  });
  setCurrentViewStore(view);
}

beforeEach(() => {
  h.notify.mockReset();
  h.panelCount = 0;
  selectWorktree.mockReset();
  useWorktreeSelectionStore.setState({
    activeWorktreeId: "wt-gone",
    deletedWorktrees: new Map([["wt-gone", ghost]]),
    selectWorktree,
  });
});

afterEach(() => {
  useWorktreeSelectionStore.setState({
    activeWorktreeId: null,
    deletedWorktrees: new Map(),
    selectWorktree: originalSelectWorktree,
  });
});

describe("followLaunchRedirect (#18436)", () => {
  it("selects the live worktree and says why", () => {
    installView([{ id: "wt-main", isMainWorktree: true }]);
    followLaunchRedirect("wt-gone", "wt-main");

    expect(selectWorktree).toHaveBeenCalledWith("wt-main", { source: "user" });
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![0]).toMatchObject({
      type: "info",
      title: "Switched to main worktree",
      message: "feature/login was deleted, so new panels open here.",
    });
  });

  it("names a worktree that isn't main by its branch", () => {
    installView([{ id: "wt-other" }]);
    followLaunchRedirect("wt-gone", "wt-other");
    expect(h.notify.mock.calls[0]![0]).toMatchObject({ title: "Switched to wt-other" });
  });

  it("moves no one when the hard limit will refuse the panel", () => {
    installView([{ id: "wt-main", isMainWorktree: true }]);
    h.panelCount = usePanelLimitStore.getState().hardLimit;
    followLaunchRedirect("wt-gone", "wt-main");

    expect(selectWorktree).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("still follows at the limit when nothing new is added", () => {
    installView([{ id: "wt-main", isMainWorktree: true }]);
    h.panelCount = usePanelLimitStore.getState().hardLimit;
    followLaunchRedirect("wt-gone", "wt-main", { addsPanel: false });
    expect(selectWorktree).toHaveBeenCalledWith("wt-main", { source: "user" });
  });
});

describe("redirectFromDeletedWorktree (#18436)", () => {
  it("sends a deleted selection to main, following only when asked", () => {
    installView([{ id: "wt-feature" }, { id: "wt-main", isMainWorktree: true }]);

    expect(redirectFromDeletedWorktree(false)).toEqual({
      worktreeId: "wt-main",
      path: "/repo/wt-main",
    });
    expect(selectWorktree).not.toHaveBeenCalled();

    redirectFromDeletedWorktree(true);
    expect(selectWorktree).toHaveBeenCalledWith("wt-main", { source: "user" });
  });

  it("answers through the store accessor the action definitions use", () => {
    installView([{ id: "wt-main", isMainWorktree: true }]);
    expect(redirectLaunchFromDeletedWorktree(false)?.worktreeId).toBe("wt-main");
    expect(redirectLaunchFromDeletedWorktree(false, "wt-main")).toBeNull();
  });

  it("leaves a live selection, and a missing id that isn't a deleted row, alone", () => {
    installView([{ id: "wt-main", isMainWorktree: true }]);
    expect(redirectFromDeletedWorktree(true, "wt-main")).toBeNull();
    expect(redirectFromDeletedWorktree(true, "wt-unknown")).toBeNull();
    expect(redirectFromDeletedWorktree(true, null)).toBeNull();
    expect(selectWorktree).not.toHaveBeenCalled();
  });

  it("waits for the list rather than redirecting on a guess", () => {
    installView([{ id: "wt-main", isMainWorktree: true }], {
      isInitialized: false,
      isLoading: true,
    });
    expect(redirectFromDeletedWorktree(true)).toBeNull();
  });

  it("redirects once a stopped service has given up loading", () => {
    installView([{ id: "wt-main", isMainWorktree: true }], {
      isInitialized: false,
      isLoading: false,
    });
    expect(redirectFromDeletedWorktree(false)?.worktreeId).toBe("wt-main");
  });

  it("has nowhere to go with nothing live left", () => {
    installView([]);
    expect(redirectFromDeletedWorktree(true)).toBeNull();
    expect(selectWorktree).not.toHaveBeenCalled();
  });
});
