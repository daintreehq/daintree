import { describe, expect, it } from "vitest";
import {
  FILE_BROWSER_WORKTREE_DELETED_REASON,
  FILE_BROWSER_WORKTREES_LOADING_REASON,
  fileBrowserContextWorktreeId,
  fileBrowserTargetUnavailableReason,
} from "../fileBrowserTarget";

const view = (ids: string[], isInitialized = true, isLoading = !isInitialized) => ({
  worktrees: new Map(ids.map((id) => [id, {}])),
  isInitialized,
  isLoading,
});

describe("fileBrowserTargetUnavailableReason (#18436)", () => {
  it("allows a live target, and no target (the workspace root)", () => {
    expect(fileBrowserTargetUnavailableReason("wt-1", view(["wt-1"]))).toBeUndefined();
    expect(fileBrowserTargetUnavailableReason(undefined, view([]))).toBeUndefined();
    expect(fileBrowserTargetUnavailableReason(null, null)).toBeUndefined();
  });

  it("allows a live target even before the list reports itself loaded", () => {
    expect(fileBrowserTargetUnavailableReason("wt-1", view(["wt-1"], false))).toBeUndefined();
  });

  it("calls an unresolved target deleted once the list has loaded", () => {
    expect(fileBrowserTargetUnavailableReason("wt-gone", view(["wt-1"]))).toBe(
      FILE_BROWSER_WORKTREE_DELETED_REASON
    );
  });

  it("calls it deleted once a stopped service has given up loading", () => {
    // `setFatalError` clears both flags and keeps the map: nothing is coming.
    expect(fileBrowserTargetUnavailableReason("wt-gone", view(["wt-1"], false, false))).toBe(
      FILE_BROWSER_WORKTREE_DELETED_REASON
    );
  });

  it("doesn't call a restored selection deleted before the list loads", () => {
    expect(fileBrowserTargetUnavailableReason("wt-1", view([], false))).toBe(
      FILE_BROWSER_WORKTREES_LOADING_REASON
    );
    expect(fileBrowserTargetUnavailableReason("wt-1", null)).toBe(
      FILE_BROWSER_WORKTREES_LOADING_REASON
    );
  });
});

describe("fileBrowserContextWorktreeId", () => {
  it("takes focus first, then the active worktree", () => {
    expect(fileBrowserContextWorktreeId("wt-focus", "wt-active")).toBe("wt-focus");
    expect(fileBrowserContextWorktreeId(null, "wt-active")).toBe("wt-active");
    expect(fileBrowserContextWorktreeId(undefined, "wt-active")).toBe("wt-active");
    expect(fileBrowserContextWorktreeId(undefined, null)).toBeUndefined();
  });
});
