import { describe, expect, it } from "vitest";
import { isWorktreeListPending, resolveAmbientWorktree } from "../fileBrowserTarget";

const view = (ids: string[], isInitialized = true, isLoading = !isInitialized) => ({
  worktrees: new Map(ids.map((id) => [id, {}])),
  isInitialized,
  isLoading,
});
const toMain = () => "wt-main";
const nowhere = () => null;

describe("resolveAmbientWorktree (#18436)", () => {
  it("names no target when nothing is selected, so the workspace root opens", () => {
    expect(resolveAmbientWorktree(undefined, null, view(["wt-main"]), toMain)).toEqual({
      kind: "none",
    });
  });

  it("keeps a live focused worktree over the active one", () => {
    expect(resolveAmbientWorktree("wt-1", "wt-2", view(["wt-1", "wt-2"]), toMain)).toEqual({
      kind: "live",
      worktreeId: "wt-1",
    });
  });

  it("falls to a live active worktree when only the focus is stale", () => {
    expect(resolveAmbientWorktree("wt-gone", "wt-2", view(["wt-2"]), toMain)).toEqual({
      kind: "live",
      worktreeId: "wt-2",
    });
  });

  it("sends a selection that's gone to the live fallback", () => {
    expect(resolveAmbientWorktree("wt-gone", "wt-gone", view(["wt-main"]), toMain)).toEqual({
      kind: "live",
      worktreeId: "wt-main",
      redirectedFrom: "wt-gone",
    });
  });

  it("reports a selection that's gone with nothing live left", () => {
    expect(resolveAmbientWorktree("wt-gone", null, view([]), nowhere)).toEqual({
      kind: "gone",
      worktreeId: "wt-gone",
    });
  });

  it("never redirects before the list first arrives", () => {
    expect(resolveAmbientWorktree("wt-restored", null, view(["wt-main"], false), toMain)).toEqual({
      kind: "pending",
      worktreeId: "wt-restored",
    });
    expect(resolveAmbientWorktree(undefined, "wt-restored", null, toMain)).toEqual({
      kind: "pending",
      worktreeId: "wt-restored",
    });
  });

  it("redirects once a stopped service has given up loading", () => {
    // `setFatalError` clears both flags and keeps the map: nothing is coming.
    expect(
      resolveAmbientWorktree("wt-gone", null, view(["wt-main"], false, false), toMain)
    ).toEqual({ kind: "live", worktreeId: "wt-main", redirectedFrom: "wt-gone" });
  });

  it("keeps a live target before the list reports itself loaded", () => {
    expect(resolveAmbientWorktree("wt-1", null, view(["wt-1"], false), nowhere)).toEqual({
      kind: "live",
      worktreeId: "wt-1",
    });
  });
});

describe("isWorktreeListPending", () => {
  it("is pending only before the first load finishes", () => {
    expect(isWorktreeListPending({ isInitialized: false, isLoading: true })).toBe(true);
    expect(isWorktreeListPending({ isInitialized: false, isLoading: false })).toBe(false);
    expect(isWorktreeListPending({ isInitialized: true, isLoading: true })).toBe(false);
  });
});
