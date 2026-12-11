import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  notify: vi.fn(),
  dispatch: vi.fn(),
  selectWorktree: vi.fn(),
  setFocusedWorktree: vi.fn(),
  activeWorktreeId: null as string | null,
  worktrees: new Map<string, { id: string; isMainWorktree?: boolean; name: string }>(),
}));

vi.mock("@/lib/notify", () => ({ notify: h.notify }));
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch: h.dispatch } }));
vi.mock("@/store/createWorktreeStore", () => ({
  getCurrentViewStoreOrNull: () => ({ getState: () => ({ worktrees: h.worktrees }) }),
}));
vi.mock("@/store/worktreeStore", () => ({
  useWorktreeSelectionStore: {
    getState: () => ({
      activeWorktreeId: h.activeWorktreeId,
      selectWorktree: h.selectWorktree,
      setFocusedWorktree: h.setFocusedWorktree,
    }),
  },
}));

import { openFileBrowserFromUi, reportFileBrowserRefusal } from "../fileBrowserRefusal";
import { PANEL_LIMIT_ERROR_SUFFIX } from "@/services/actions/definitions/panelLimitError";

const PANEL_LIMIT_MESSAGE = `Can't open another panel: ${PANEL_LIMIT_ERROR_SUFFIX}`;

interface Toast {
  type: string;
  priority?: string;
  message: string;
  action: { label: string; onClick: () => void };
}

const lastToast = () => h.notify.mock.calls.at(-1)![0] as Toast;

describe("reportFileBrowserRefusal (#18436)", () => {
  beforeEach(() => {
    h.worktrees = new Map();
    h.activeWorktreeId = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("names a deleted worktree and goes to the main one, never Retry", () => {
    h.worktrees = new Map([
      ["wt-feature", { id: "wt-feature", name: "feature" }],
      ["wt-main", { id: "wt-main", isMainWorktree: true, name: "main" }],
    ]);
    h.activeWorktreeId = "wt-gone";

    reportFileBrowserRefusal({ message: "Worktree not found: wt-gone" });

    const toast = lastToast();
    expect(toast.type).toBe("error");
    // `uiFeedback` alone resolves to an inbox-only row nobody sees.
    expect(toast.priority).toBe("high");
    expect(toast.message).toMatch(/deleted/);
    expect(toast.action.label).toBe("Go to main worktree");
    toast.action.onClick();
    expect(h.selectWorktree).toHaveBeenCalledWith("wt-main");
  });

  it("goes to another live worktree when there is no main", () => {
    h.worktrees = new Map([["wt-other", { id: "wt-other", name: "other" }]]);

    reportFileBrowserRefusal({ message: "Worktree not found: wt-gone" });

    const toast = lastToast();
    expect(toast.action.label).toBe("Go to another worktree");
    toast.action.onClick();
    expect(h.selectWorktree).toHaveBeenCalledWith("wt-other");
  });

  it("repairs a stale focus when the fallback is already active", () => {
    // `selectWorktree` returns early for the active id, which would leave
    // focus on the deleted one and the next press refused again.
    h.worktrees = new Map([["wt-main", { id: "wt-main", isMainWorktree: true, name: "main" }]]);
    h.activeWorktreeId = "wt-main";

    reportFileBrowserRefusal({ message: "Worktree not found: wt-gone" });
    lastToast().action.onClick();

    expect(h.setFocusedWorktree).toHaveBeenCalledWith("wt-main");
    expect(h.selectWorktree).not.toHaveBeenCalled();
  });

  it("offers a workspace when no live worktree is left", () => {
    reportFileBrowserRefusal({ message: "Worktree not found: wt-gone" });

    const toast = lastToast();
    expect(toast.action.label).not.toBe("Retry");
    toast.action.onClick();
    expect(h.dispatch).toHaveBeenCalledWith("project.switcherPalette", undefined, {
      source: "user",
    });
  });

  it("tells a workspace-less view to open a project or scratch", () => {
    reportFileBrowserRefusal({ message: "No folder to browse" });

    const toast = lastToast();
    expect(toast.message).toMatch(/project or scratch/);
    expect(toast.action.label).not.toBe("Retry");
    toast.action.onClick();
    expect(h.dispatch).toHaveBeenCalledWith("project.switcherPalette", undefined, {
      source: "user",
    });
  });

  it("adds no second toast to a full grid (#11666)", () => {
    reportFileBrowserRefusal({ message: PANEL_LIMIT_MESSAGE });
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("keeps Retry for a refusal it can't name", () => {
    reportFileBrowserRefusal({ message: "Something else" });
    const toast = lastToast();
    expect(toast.action.label).toBe("Retry");
    h.dispatch.mockResolvedValue({ ok: true });
    toast.action.onClick();
    expect(h.dispatch).toHaveBeenCalledWith("worktree.openFileBrowserPanel", undefined, {
      source: "user",
    });
  });

  it("reports a refused press from the UI", async () => {
    h.dispatch.mockResolvedValue({ ok: false, error: { message: "No folder to browse" } });
    openFileBrowserFromUi();
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1));
  });

  it("stays quiet when the browser opens", async () => {
    h.dispatch.mockResolvedValue({ ok: true });
    openFileBrowserFromUi();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.notify).not.toHaveBeenCalled();
  });
});
