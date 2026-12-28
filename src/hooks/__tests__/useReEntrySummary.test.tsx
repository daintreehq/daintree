// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useReEntrySummary } from "../useReEntrySummary";
import { useNotificationHistoryStore } from "@/store/slices/notificationHistorySlice";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
import { getViewWorkspaceId } from "@/store/viewWorkspaceId";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { usePanelStore } from "@/store/panelStore";
import type { Project } from "@shared/types";
import type { Scratch } from "@shared/types/scratch";
import type { BrowserPanelData } from "@shared/types/panel";
import { APP_SOURCE_LABEL } from "@/lib/notificationSourceLabel";

vi.mock("@/store/createWorktreeStore", () => ({
  getCurrentViewStoreOrNull: vi.fn(),
}));

vi.mock("@/store/viewWorkspaceId", () => ({
  getViewWorkspaceId: vi.fn(() => "proj-here"),
}));

type ReturnedListener = (payload: { awaySince: number; returnedAt: number }) => void;

const returnedListeners = new Set<ReturnedListener>();
let leftAt = 0;

/** The user leaves Daintree; only main sees it. */
function leave(): void {
  leftAt = Date.now();
}

/** Main tells this view the user is back, which may be later than they came back. */
function comeBack(returnedAt = Date.now()): void {
  act(() => {
    for (const listener of [...returnedListeners]) listener({ awaySince: leftAt, returnedAt });
  });
}

beforeEach(() => {
  returnedListeners.clear();
  localStorage.clear();
  Object.defineProperty(window, "electron", {
    configurable: true,
    writable: true,
    value: {
      events: {
        on: (name: string, listener: ReturnedListener) => {
          if (name !== "app:returned") return () => {};
          returnedListeners.add(listener);
          return () => returnedListeners.delete(listener);
        },
      },
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(window, "electron");
});

function addEntry(
  overrides: Partial<{
    type: "success" | "error" | "info" | "warning";
    message: string;
    title: string;
    seenAsToast: boolean;
    context: {
      worktreeId?: string;
      projectId?: string;
      hostName?: string;
      panelId?: string;
      eventKind?: "systemMemory" | "host";
    };
  }> = {}
) {
  useNotificationHistoryStore.getState().addEntry({
    type: overrides.type ?? "success",
    message: overrides.message ?? "Test",
    title: overrides.title,
    seenAsToast: overrides.seenAsToast,
    ...(overrides.context ? { context: overrides.context } : {}),
  });
}

function project(id: string, name: string): Project {
  return { id, name, path: `/work/${name}`, emoji: "", lastOpened: 0 };
}

function scratch(id: string, name: string): Scratch {
  return { id, name, path: `/scratches/${id}`, createdAt: 0, lastOpened: 0 };
}

function panel(id: string): BrowserPanelData {
  return { id, kind: "browser", title: id, location: "grid" };
}

function comeBackAfter(ms: number) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  comeBack();
  Date.now = realNow;
}

describe("useReEntrySummary", () => {
  beforeEach(async () => {
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0 });
    useProjectStore.setState({ projects: [], currentProject: null });
    useScratchStore.setState({ scratches: [] });
    usePanelStore.setState({ panelsById: {} });
    vi.mocked(getViewWorkspaceId).mockReturnValue("proj-here");
    const { getCurrentViewStoreOrNull } = await import("@/store/createWorktreeStore");
    vi.mocked(getCurrentViewStoreOrNull).mockReturnValue(null);
  });

  it("shows a summary of unseen entries on a return", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();

    addEntry({
      type: "error",
      message: "Build failed",
      context: { worktreeId: "wt-1" },
    });
    addEntry({
      type: "success",
      message: "Agent done",
      context: { worktreeId: "wt-2" },
    });

    const realNow = Date.now;
    const later = realNow() + 5000;
    Date.now = () => later;

    comeBack();

    Date.now = realNow;

    expect(result.current.visible).toBe(true);
    expect(result.current.entries).toHaveLength(2);
    expect(result.current.rows).toHaveLength(2);
    expect(result.current.rows[0]!.highlight.type).toBe("error");
    expect(result.current.rows[1]!.highlight.type).toBe("success");
  });

  it("does not show summary when no unseen entries exist", () => {
    const { result } = renderHook(() => useReEntrySummary());

    addEntry({
      type: "success",
      message: "Seen",
      seenAsToast: true,
      context: { worktreeId: "wt-1" },
    });

    leave();
    comeBackAfter(5000);

    expect(result.current.visible).toBe(false);
  });

  it("excludes already-summarized entries on the next return", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "success",
      message: "First batch",
      context: { worktreeId: "wt-1" },
    });

    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;

    now += 5000;
    comeBack();

    expect(result.current.visible).toBe(true);
    expect(result.current.entries).toHaveLength(1);

    act(() => {
      result.current.dismiss();
    });

    leave();

    now += 5000;
    addEntry({
      type: "error",
      message: "Second batch",
      context: { worktreeId: "wt-1" },
    });

    now += 5000;
    comeBack();

    Date.now = realNow;

    expect(result.current.visible).toBe(true);
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]!.message).toBe("Second batch");
  });

  it("leaves out memory warnings while those notices are silenced, and nothing else (#18584)", () => {
    const { result } = renderHook(() => useReEntrySummary());
    const leaveAndReturn = () => {
      leave();
      addEntry({ type: "warning", title: "High memory", context: { eventKind: "systemMemory" } });
      addEntry({ type: "warning", title: "Host lost", context: { eventKind: "host" } });
      comeBackAfter(5000);
      return result.current.entries.map((e) => e.title).sort();
    };

    useNotificationSettingsStore.setState({ systemMemoryEnabled: false });
    try {
      expect(leaveAndReturn()).toEqual(["Host lost"]);
    } finally {
      useNotificationSettingsStore.setState({ systemMemoryEnabled: true });
    }
    useNotificationHistoryStore.setState({ entries: [] });
    expect(leaveAndReturn()).toEqual(["High memory", "Host lost"]);
  });

  it("dismiss hides the summary", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "success",
      message: "Test",
      context: { worktreeId: "wt-1" },
    });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.visible).toBe(true);

    act(() => {
      result.current.dismiss();
    });

    expect(result.current.visible).toBe(false);
  });

  it("groups entries by worktreeId and picks worst severity and highlight title", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "info",
      message: "Info message",
      title: "Info Title",
      context: { worktreeId: "wt-1" },
    });
    addEntry({
      type: "error",
      message: "Error message",
      title: "Error Title",
      context: { worktreeId: "wt-1" },
    });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.visible).toBe(true);
    expect(result.current.rows).toHaveLength(1);
    expect(result.current.rows[0]!.key).toBe("worktree:wt-1");
    expect(result.current.rows[0]!.highlight.type).toBe("error");
    expect(result.current.rows[0]!.highlightTitle).toBe("Error Title");
    expect(result.current.rows[0]!.entryCount).toBe(2);
  });

  it("falls back to message when title is undefined", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "warning",
      message: "Warning fallback",
      context: { worktreeId: "wt-1" },
    });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.rows[0]!.highlightTitle).toBe("Warning fallback");
  });

  it("sorts rows by severity, then entry count, then worktree name", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "info",
      message: "A",
      context: { worktreeId: "wt-info" },
    });
    addEntry({
      type: "error",
      message: "B",
      context: { worktreeId: "wt-error" },
    });
    addEntry({
      type: "warning",
      message: "C",
      context: { worktreeId: "wt-warn" },
    });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.rows[0]!.highlight.type).toBe("error");
    expect(result.current.rows[1]!.highlight.type).toBe("warning");
    expect(result.current.rows[2]!.highlight.type).toBe("info");
  });

  it("caps rows at 3 and sets overflowCount", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    for (let i = 0; i < 5; i++) {
      addEntry({
        type: "info",
        message: `Entry ${i}`,
        context: { worktreeId: `wt-${i}` },
      });
    }

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.rows).toHaveLength(3);
    expect(result.current.overflowCount).toBe(2);
    // The overflow is part of the summary ("+2 more"), so its entries are marked too.
    expect(result.current.entries).toHaveLength(5);
    expect(useNotificationHistoryStore.getState().entries.every((e) => e.summarized)).toBe(true);
  });

  it("resolves worktree name from current view store", async () => {
    const { getCurrentViewStoreOrNull } = await import("@/store/createWorktreeStore");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    vi.mocked(getCurrentViewStoreOrNull).mockReturnValue({
      getState: () => ({
        worktrees: new Map([
          [
            "wt-1",
            {
              id: "wt-1",
              path: "/tmp/wt-1",
              name: "feature-xyz",
              isCurrent: false,
              worktreeId: "wt-1",
            },
          ],
        ]),
      }),
    } as ReturnType<typeof getCurrentViewStoreOrNull>);

    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "success",
      message: "Done",
      context: { worktreeId: "wt-1" },
    });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.rows[0]!.label).toBe("feature-xyz");
  });

  it("names an unresolved worktree by the last segment of its path, not a prefix of it", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "success",
      message: "Done",
      context: { worktreeId: "/Users/dev/Projects/atlas-api-worktrees/feature-rate-limits" },
    });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    // A worktree id is its path: its first twelve characters are the user's
    // home directory, the same for every worktree; its last segment is which.
    expect(result.current.rows[0]!.label).toBe("feature-rate-limits");
  });

  it("falls back to the path's last segment when the worktree name is empty", async () => {
    const { getCurrentViewStoreOrNull } = await import("@/store/createWorktreeStore");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    vi.mocked(getCurrentViewStoreOrNull).mockReturnValue({
      getState: () => ({
        worktrees: new Map([
          [
            "/tmp/work/wt-one",
            {
              id: "/tmp/work/wt-one",
              path: "/tmp/work/wt-one",
              name: "",
              isCurrent: false,
              worktreeId: "/tmp/work/wt-one",
            },
          ],
        ]),
      }),
    } as ReturnType<typeof getCurrentViewStoreOrNull>);

    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "success", message: "Done", context: { worktreeId: "/tmp/work/wt-one" } });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.rows[0]!.label).toBe("wt-one");
  });

  it("sorts by name as tiebreaker when severity and count are equal", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "info", message: "Z", context: { worktreeId: "wt-zeta" } });
    addEntry({ type: "info", message: "A", context: { worktreeId: "wt-alpha" } });
    addEntry({ type: "info", message: "B", context: { worktreeId: "wt-beta" } });

    const realNow = Date.now;
    Date.now = () => realNow() + 5000;

    comeBack();

    Date.now = realNow;

    expect(result.current.rows[0]!.key).toBe("worktree:wt-alpha");
    expect(result.current.rows[1]!.key).toBe("worktree:wt-beta");
    expect(result.current.rows[2]!.key).toBe("worktree:wt-zeta");
  });

  it("gives entries with no worktree a row for their project", () => {
    useProjectStore.setState({
      projects: [project("proj-decoy", "decoy"), project("proj-here", "atlas-api")],
      currentProject: project("proj-here", "atlas-api"),
    });
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "warning",
      message: "Recipes failed to load",
      context: { projectId: "proj-here" },
    });
    addEntry({
      type: "success",
      message: "Done",
      context: { worktreeId: "wt-1", projectId: "proj-here" },
    });

    comeBackAfter(5000);

    expect(result.current.visible).toBe(true);
    expect(result.current.rows.map((r) => r.label)).toEqual(["atlas-api", "wt-1"]);
    expect(result.current.rows[0]!.key).toBe("workspace");
    expect(useNotificationHistoryStore.getState().entries.every((e) => e.summarized)).toBe(true);
  });

  it("keeps the project's own entries apart from the app's", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "info", message: "Recipes loaded", context: { projectId: "proj-here" } });
    addEntry({ type: "warning", message: "Disk space low" });

    comeBackAfter(5000);

    expect(result.current.rows.map((r) => [r.key, r.label])).toEqual([
      ["app", APP_SOURCE_LABEL],
      ["workspace", "This project"],
    ]);
  });

  it("names a scratch workspace's row after the scratch this view was made for", () => {
    vi.mocked(getViewWorkspaceId).mockReturnValue("scratch-1");
    useScratchStore.setState({
      scratches: [scratch("scratch-0", "Decoy"), scratch("scratch-1", "Spike")],
    });
    useProjectStore.setState({ currentProject: project("proj-elsewhere", "Elsewhere") });
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "info", message: "Mine", context: { projectId: "scratch-1" } });
    addEntry({ type: "info", message: "Not mine", context: { projectId: "proj-elsewhere" } });

    comeBackAfter(5000);

    expect(result.current.rows.map((r) => r.label)).toEqual(["Spike"]);
    expect(result.current.entries.map((e) => e.message)).toEqual(["Mine"]);
  });

  it("falls back to the current project when the view has no workspace id", () => {
    vi.mocked(getViewWorkspaceId).mockReturnValue(null);
    useProjectStore.setState({
      projects: [project("proj-a", "atlas")],
      currentProject: project("proj-a", "atlas"),
    });
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "info", message: "Here", context: { projectId: "proj-a" } });
    addEntry({ type: "info", message: "There", context: { projectId: "proj-b" } });

    comeBackAfter(5000);

    expect(result.current.entries.map((e) => e.message)).toEqual(["Here"]);
    expect(result.current.rows[0]!.label).toBe("atlas");
  });

  it("gives entries from the app itself a row named after the app", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "warning", message: "Disk space low" });

    comeBackAfter(5000);

    expect(result.current.visible).toBe(true);
    expect(result.current.rows).toHaveLength(1);
    expect(result.current.rows[0]!.label).toBe(APP_SOURCE_LABEL);
    expect(result.current.rows[0]!.highlightTitle).toBe("Disk space low");
    expect(useNotificationHistoryStore.getState().entries[0]!.summarized).toBe(true);
  });

  it("leaves out another project's entries and leaves them unsummarized", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({
      type: "error",
      message: "Elsewhere",
      context: { worktreeId: "/work/other-repo/feature-x", projectId: "proj-other" },
    });
    addEntry({
      type: "info",
      message: "Closed idle project",
      context: { projectId: "proj-other" },
    });
    addEntry({
      type: "success",
      message: "Here",
      context: { worktreeId: "wt-1", projectId: "proj-here" },
    });

    comeBackAfter(5000);

    expect(result.current.visible).toBe(true);
    expect(result.current.rows.map((r) => r.key)).toEqual(["worktree:wt-1"]);
    expect(result.current.entries.map((e) => e.message)).toEqual(["Here"]);
    const byMessage = new Map(
      useNotificationHistoryStore.getState().entries.map((e) => [e.message, e.summarized])
    );
    expect(byMessage.get("Elsewhere")).toBe(false);
    expect(byMessage.get("Closed idle project")).toBe(false);
    expect(byMessage.get("Here")).toBe(true);
    // All three still wait unread in the inbox.
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(3);
  });

  it("leaves out another host's entries", () => {
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "info", message: "Agent waiting", context: { hostName: "build-box" } });
    addEntry({ type: "success", message: "Here", context: { worktreeId: "wt-1" } });

    comeBackAfter(5000);

    expect(result.current.rows.map((r) => r.key)).toEqual(["worktree:wt-1"]);
    expect(result.current.entries.map((e) => e.message)).toEqual(["Here"]);
    const byMessage = new Map(
      useNotificationHistoryStore.getState().entries.map((e) => [e.message, e.summarized])
    );
    expect(byMessage.get("Agent waiting")).toBe(false);
    expect(byMessage.get("Here")).toBe(true);
  });

  it("claims a panel-only entry only when this view holds the panel", () => {
    usePanelStore.setState({ panelsById: { "panel-here": panel("panel-here") } });
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    addEntry({ type: "warning", message: "Mine", context: { panelId: "panel-here" } });
    addEntry({ type: "warning", message: "Another view's", context: { panelId: "panel-there" } });
    // A project id settles ownership on its own, even once the panel is gone.
    addEntry({
      type: "warning",
      message: "Closed here",
      context: { projectId: "proj-here", panelId: "panel-closed" },
    });

    comeBackAfter(5000);

    expect(result.current.entries.map((e) => e.message).sort()).toEqual(["Closed here", "Mine"]);
    const byMessage = new Map(
      useNotificationHistoryStore.getState().entries.map((e) => [e.message, e.summarized])
    );
    expect(byMessage.get("Mine")).toBe(true);
    expect(byMessage.get("Closed here")).toBe(true);
    expect(byMessage.get("Another view's")).toBe(false);
  });

  it("times a row by its highlighted entry, not its latest one", () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    now += 1000;
    addEntry({
      type: "error",
      message: "Build failed",
      context: { worktreeId: "wt-1", panelId: "panel-build" },
    });
    const errorAt = now;
    now += 60_000;
    addEntry({
      type: "info",
      message: "Agent idle",
      context: { worktreeId: "wt-1", panelId: "panel-agent" },
    });
    now += 5000;
    comeBack();
    Date.now = realNow;

    expect(result.current.rows[0]!.highlightTitle).toBe("Build failed");
    expect(result.current.rows[0]!.highlight.timestamp).toBe(errorAt);
    expect(result.current.rows[0]!.highlight.context?.panelId).toBe("panel-build");
    expect(result.current.shownAt).toBe(now);
  });

  it("highlights the latest of equally severe entries, with its own time and address", () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    // The history prepends, so the later entry is added first: the loop then
    // starts on the older one and has to move to the newer by its timestamp.
    now += 61_000;
    addEntry({
      type: "error",
      message: "Second failure",
      context: { worktreeId: "wt-1", panelId: "panel-second" },
    });
    const secondAt = now;
    now -= 60_000;
    addEntry({
      type: "error",
      message: "First failure",
      context: { worktreeId: "wt-1", panelId: "panel-first" },
    });
    now += 65_000;
    comeBack();
    Date.now = realNow;

    const row = result.current.rows[0]!;
    expect(row.highlightTitle).toBe("Second failure");
    expect(row.highlight.timestamp).toBe(secondAt);
    expect(row.highlight.context?.panelId).toBe("panel-second");
  });

  it("only includes entries created during the absence", () => {
    const realNow = Date.now;
    let now = 10000;
    Date.now = () => now;

    const { result } = renderHook(() => useReEntrySummary());

    addEntry({
      type: "info",
      message: "Old low-priority",
      context: { worktreeId: "wt-old" },
    });

    now += 5000;
    leave();

    now += 1000;
    addEntry({
      type: "error",
      message: "During blur",
      context: { worktreeId: "wt-new" },
    });

    now += 4000;
    comeBack();

    Date.now = realNow;

    expect(result.current.visible).toBe(true);
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]!.message).toBe("During blur");
  });

  it("never reads a project switch as an absence, and leaves its entries unread (#18583)", () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    // The view has focus and its frames run, so nothing but the hook's own
    // choice keeps it quiet.
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    const { result } = renderHook(() => useReEntrySummary());

    // What this view sees of a switch away and back, with Daintree in front.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    now += 1000;
    addEntry({ type: "error", message: "Build failed", context: { projectId: "proj-here" } });
    addEntry({ type: "warning", message: "High system memory use" });
    now += 60_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    Date.now = realNow;
    hasFocus.mockRestore();
    vi.unstubAllGlobals();

    expect(result.current.visible).toBe(false);
    const { entries, unreadCount } = useNotificationHistoryStore.getState();
    expect(unreadCount).toBe(2);
    expect(entries.map((e) => [e.seenAsToast, e.summarized])).toEqual([
      [false, false],
      [false, false],
    ]);
  });

  it("leaves out what was raised after the return, when the view hears of it late", () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    const { result } = renderHook(() => useReEntrySummary());

    leave();
    now += 1000;
    addEntry({ type: "error", message: "While away" });
    now += 60_000;
    const returnedAt = now;
    now += 200;
    addEntry({ type: "error", message: "Sent while away, filed late" });
    now += 10_000;
    addEntry({ type: "error", message: "Back already" });
    comeBack(returnedAt);
    Date.now = realNow;

    expect(result.current.entries.map((e) => e.message)).toEqual([
      "Sent while away, filed late",
      "While away",
    ]);
  });

  it("summarizes an app-wide entry once across views, however late a view files it (#18583)", () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    const file = (id: string, message: string) =>
      useNotificationHistoryStore.getState().addEntry({ id, type: "warning", message });

    const first = renderHook(() => useReEntrySummary());
    leave();
    now += 1000;
    file("memory:recovered", "Memory use is back to normal");
    now += 60_000;
    comeBack();
    expect(first.result.current.entries.map((e) => e.id)).toEqual(["memory:recovered"]);
    first.unmount();

    // Another project's view, with its own inbox. It was frozen until the next
    // absence, so it files the same broadcast row only then.
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0 });
    const second = renderHook(() => useReEntrySummary());
    now += 60_000;
    leave();
    now += 1000;
    file("memory:recovered", "Memory use is back to normal");
    file("disk:low", "Disk space low");
    now += 60_000;
    comeBack();
    Date.now = realNow;

    expect(second.result.current.entries.map((e) => e.id)).toEqual(["disk:low"]);
  });

  it("stops listening when it unmounts", () => {
    const { unmount } = renderHook(() => useReEntrySummary());
    expect(returnedListeners.size).toBe(1);
    unmount();
    expect(returnedListeners.size).toBe(0);
  });
});
