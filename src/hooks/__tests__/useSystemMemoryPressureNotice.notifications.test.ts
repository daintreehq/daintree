// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SystemMemoryPressureDelivery } from "@shared/types/ipc/system";

vi.mock("@/lib/platform", () => ({ isMac: () => true }));
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch: vi.fn() } }));

const CRITICAL: SystemMemoryPressureDelivery = {
  status: "degraded",
  swapUsedPercent: null,
  swapKind: "swap",
  fseventsdRssMb: null,
  kernelPressureLevel: "critical",
  escalated: false,
  workloads: null,
  episodeId: "episode-1",
  fileInbox: true,
};
const WARNING: SystemMemoryPressureDelivery = {
  ...CRITICAL,
  swapUsedPercent: 91,
  kernelPressureLevel: null,
};
const NORMAL: SystemMemoryPressureDelivery = {
  ...CRITICAL,
  status: "normal",
  kernelPressureLevel: null,
  fileInbox: false,
};
/** What Main tells a view that loads with nothing open. */
const nothingOpen = (noEpisodeAt = Date.now()): SystemMemoryPressureDelivery => ({
  ...NORMAL,
  replay: true,
  episodeId: null,
  noEpisodeAt,
});

// Main's once-per-episode claims, shared by every view the test loads (#18274).
const granted = new Set<string>();
/** Main's refusal while notices are silenced: every surface but the critical toast (#18584). */
let silenced = false;
const memoryNotices = {
  claimMemoryNotice: async ({ episodeId, surface }: { episodeId: string; surface: string }) => {
    if (silenced && surface !== "critical-toast") return false;
    const key = `${episodeId}:${surface}`;
    if (granted.has(key)) return false;
    granted.add(key);
    return true;
  },
  releaseMemoryNotice: async ({ episodeId, surface }: { episodeId: string; surface: string }) => {
    granted.delete(`${episodeId}:${surface}`);
  },
};

// The handler's episode latches are module state, so each test loads the
// handler and the stores it writes together from a fresh module graph. A second
// load over the same localStorage is a second project view (#18274).
async function load() {
  vi.resetModules();
  const [notice, launch, { useNotificationStore }, history, settings, sidebar, notifyModule] =
    await Promise.all([
      import("../useSystemMemoryPressureNotice"),
      import("@/services/systemMemoryLaunchNotice"),
      import("@/store/notificationStore"),
      import("@/store/slices/notificationHistorySlice"),
      import("@/store/notificationSettingsStore"),
      import("@/store/systemMemoryNoticeStore"),
      import("@/lib/notify"),
    ]);
  settings.useNotificationSettingsStore.setState({
    enabled: true,
    hydrated: true,
    quietHoursEnabled: false,
  });
  const liveToasts = () =>
    useNotificationStore
      .getState()
      .notifications.filter((n) => !n.dismissed && n.placement !== "grid-bar");
  const gridBars = () =>
    useNotificationStore
      .getState()
      .notifications.filter((n) => !n.dismissed && n.placement === "grid-bar");
  const activeRows = () =>
    history.useNotificationHistoryStore.getState().entries.filter((e) => !e.archivedAt);
  return {
    handle: notice.handleSystemMemoryPressure,
    hearSilenced: notice.handleSystemMemoryNoticesSilenced,
    /** A visible agent launch, then Main's answer to the claim it makes. */
    launchAgent: async () => {
      launch.noteVisibleAgentLaunch();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    /** What a return to this view would report as news. */
    unseen: () =>
      history.useNotificationHistoryStore
        .getState()
        .entries.filter((e) => !e.seenAsToast && !e.summarized),
    startQuietPeriod: notifyModule.setStartupQuietPeriod,
    gridBars,
    liveToasts,
    activeRows,
    history,
    sidebarNotice: () => sidebar.useSystemMemoryNoticeStore.getState().notice,
  };
}

type View = Awaited<ReturnType<typeof load>>;

/** Main changing the setting, then telling every open view. */
function setSilenced(value: boolean, views: View[]): void {
  silenced = value;
  for (const view of views) view.hearSilenced({ silenced: value });
}

describe("system memory notice routing through notify()", () => {
  beforeEach(() => {
    localStorage.clear();
    granted.clear();
    silenced = false;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(window, "electron", {
      value: {
        notification: { showNative: vi.fn(), setSessionMuteUntil: vi.fn() },
        system: memoryNotices,
      },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the critical toast up through later escalations of the episode (#13639)", async () => {
    const { handle, liveToasts, activeRows } = await load();

    await handle(CRITICAL);
    const [toast] = liveToasts();
    expect(toast?.title).toBe("Critical system memory pressure");

    await handle({ ...CRITICAL, swapUsedPercent: 92, escalated: true });
    await handle({ ...CRITICAL, swapUsedPercent: 92, fseventsdRssMb: 36 * 1024, escalated: true });

    expect(liveToasts().map((n) => n.id)).toEqual([toast!.id]);
    const rows = activeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message).toContain("fseventsd");
  });

  it("takes the critical toast down when the escalated episode recovers", async () => {
    const { handle, liveToasts, activeRows } = await load();

    await handle(CRITICAL);
    await handle({ ...CRITICAL, swapUsedPercent: 92, escalated: true });
    await handle(NORMAL);

    expect(liveToasts().filter((n) => n.title === "Critical system memory pressure")).toEqual([]);
    expect(activeRows()).toEqual([]);
  });

  it("clears every surface in both views on recovery, adding nothing (#18584)", async () => {
    // A holds the inbox row and the launch bar; B, attended, the critical toast.
    const viewA = await load();
    await viewA.handle(WARNING);
    await viewA.launchAgent();
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await viewA.handle({ ...CRITICAL, escalated: true });
    vi.mocked(document.hasFocus).mockReturnValue(true);
    viewA.history.flushNotificationHistory();
    const viewB = await load();
    await viewB.handle({ ...CRITICAL, fileInbox: false });

    expect(viewA.gridBars()).toHaveLength(1);
    expect(viewB.liveToasts()).toHaveLength(1);
    expect(
      viewB
        .activeRows()
        .map((e) => e.id)
        .sort()
    ).toEqual(["system-memory-launch:episode-1", "system-memory-pressure:episode-1:critical"]);
    const filed = viewB.history.useNotificationHistoryStore.getState().entries.map((e) => e.id);

    for (const view of [viewA, viewB]) {
      await view.handle(NORMAL);
      expect(view.sidebarNotice()).toBeNull();
      expect(view.gridBars()).toEqual([]);
      expect(view.liveToasts()).toEqual([]);
      expect(view.activeRows()).toEqual([]);
      expect(view.unseen()).toEqual([]);
    }

    // A view opened later finds the same rows, filed away, and no other.
    const later = await load();
    const entries = later.history.useNotificationHistoryStore.getState().entries;
    expect(entries.map((e) => e.id).sort()).toEqual([...filed].sort());
    expect(later.activeRows()).toEqual([]);
  });

  it("retires rows whose recovery fell while their view reloaded, on its next load (#18584)", async () => {
    const before = await load();
    await before.handle(WARNING);
    await before.launchAgent();

    const reloaded = await load();
    expect(reloaded.activeRows()).toHaveLength(2);
    await reloaded.handle(nothingOpen());

    expect(reloaded.activeRows()).toEqual([]);
    expect((await load()).activeRows()).toEqual([]);
  });

  it("leaves the next episode's rows alone when it gets to a recovery late (#18584)", async () => {
    const closedAt = Date.now() - 1000;
    const visible = await load();
    await visible.handle({ ...WARNING, episodeId: "episode-2" });
    await visible.launchAgent();

    const behind = await load();
    await behind.handle({ ...NORMAL, noEpisodeAt: closedAt });
    await behind.handle(nothingOpen(closedAt));

    expect(behind.activeRows()).toHaveLength(2);
  });

  describe("a silenced episode's critical toast that couldn't show at first (#18584)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const RETRIES = 30_000;

    it("shows once the user is back", async () => {
      const view = await load();
      setSilenced(true, [view]);
      vi.mocked(document.hasFocus).mockReturnValue(false);
      await view.handle(CRITICAL);
      await vi.advanceTimersByTimeAsync(RETRIES);
      expect(view.liveToasts()).toEqual([]);

      vi.mocked(document.hasFocus).mockReturnValue(true);
      // Soon enough for a brief look.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(view.liveToasts().map((n) => n.title)).toEqual(["Critical system memory pressure"]);
      expect(view.activeRows()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("shows in the view the user moved to, when another gives its claim back", async () => {
      const view = await load();
      setSilenced(true, [view]);
      granted.add("episode-1:critical-toast");
      await view.handle(CRITICAL);
      expect(view.liveToasts()).toEqual([]);

      // The other window stalled before it could.
      await vi.advanceTimersByTimeAsync(5_000);
      granted.clear();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(view.liveToasts()).toHaveLength(1);
    });

    it("stops asking once another view has shown it", async () => {
      const view = await load();
      setSilenced(true, [view]);
      granted.add("episode-1:critical-toast");
      await view.handle(CRITICAL);
      await vi.advanceTimersByTimeAsync(RETRIES);

      expect(view.liveToasts()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("retries only the latest readings", async () => {
      const view = await load();
      setSilenced(true, [view]);
      vi.mocked(document.hasFocus).mockReturnValue(false);
      await view.handle(CRITICAL);
      await view.handle({ ...CRITICAL, swapUsedPercent: 92, escalated: true });
      expect(vi.getTimerCount()).toBe(1);

      vi.mocked(document.hasFocus).mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(RETRIES);
      expect(view.liveToasts().map((n) => n.message)).toEqual([expect.stringContaining("92%")]);
    });

    it("shows once a quiet period that held it ends, with the view focused throughout", async () => {
      const view = await load();
      setSilenced(true, [view]);
      view.startQuietPeriod(RETRIES + 1000);
      await view.handle(CRITICAL);
      await vi.advanceTimersByTimeAsync(RETRIES);
      expect(view.liveToasts()).toEqual([]);

      await vi.advanceTimersByTimeAsync(RETRIES);
      expect(view.liveToasts().map((n) => n.title)).toEqual(["Critical system memory pressure"]);
    });

    it.each([
      ["its recovery", NORMAL],
      ["word that nothing is open", nothingOpen()],
    ])("is owed no longer after %s", async (_name, closing) => {
      const view = await load();
      setSilenced(true, [view]);
      vi.mocked(document.hasFocus).mockReturnValue(false);
      await view.handle(CRITICAL);
      await view.handle(closing);
      vi.mocked(document.hasFocus).mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(RETRIES);

      expect(view.liveToasts()).toEqual([]);
      expect(view.sidebarNotice()).toBeNull();
    });
  });

  it("keeps a second episode quiet once silenced, in this view and another project's (#18584)", async () => {
    const viewA = await load();
    const viewB = await load();
    await viewA.handle(WARNING);
    await viewB.handle({ ...WARNING, fileInbox: false });
    await viewB.launchAgent();
    expect(viewB.gridBars()).toHaveLength(1);

    // Silenced from A: the bar B is showing goes too, the readings stay.
    setSilenced(true, [viewA, viewB]);
    expect(viewB.gridBars()).toEqual([]);
    expect(viewB.sidebarNotice()).not.toBeNull();
    for (const view of [viewA, viewB]) await view.handle(NORMAL);

    const second = { ...WARNING, episodeId: "episode-2" };
    // One that opened since the silence was set never heard it change.
    const viewC = await load();
    for (const view of [viewA, viewB, viewC]) {
      await view.handle(second);
      await view.launchAgent();
      expect(view.activeRows()).toEqual([]);
      expect(view.gridBars()).toEqual([]);
      expect(view.liveToasts()).toEqual([]);
      expect(view.sidebarNotice()).not.toBeNull();
    }
  });

  it("still toasts a silenced episode's first critical level once, with no inbox row (#18584)", async () => {
    const viewA = await load();
    const viewB = await load();
    setSilenced(true, [viewA, viewB]);

    await viewA.handle(CRITICAL);
    await viewA.handle({ ...CRITICAL, swapUsedPercent: 92, escalated: true });
    await viewB.handle(CRITICAL);

    expect(viewA.liveToasts().map((n) => n.title)).toEqual(["Critical system memory pressure"]);
    expect(viewB.liveToasts()).toEqual([]);
    expect(viewA.activeRows()).toEqual([]);
    expect(viewB.activeRows()).toEqual([]);

    for (const view of [viewA, viewB]) await view.handle(NORMAL);
    expect(viewA.liveToasts()).toEqual([]);
  });

  it("brings notices back once they are turned back on, mid-episode included (#18584)", async () => {
    const view = await load();
    setSilenced(true, [view]);
    await view.handle(WARNING);
    await view.launchAgent();
    expect(view.gridBars()).toEqual([]);

    setSilenced(false, [view]);
    await view.launchAgent();
    expect(view.gridBars()).toHaveLength(1);

    await view.handle(NORMAL);
    await view.handle({ ...WARNING, episodeId: "episode-2" });
    await view.launchAgent();
    expect(view.gridBars()).toHaveLength(1);
    expect(
      view
        .activeRows()
        .map((e) => e.id)
        .sort()
    ).toEqual(["system-memory-launch:episode-2", "system-memory-pressure:episode-2:warning"]);
  });

  it("keeps a row dismissed in one view dismissed in a view shown later in the episode (#18274)", async () => {
    const viewA = await load();
    await viewA.handle(WARNING);
    const [row] = viewA.activeRows();
    expect(row?.title).toBe("High system memory use");
    viewA.history.useNotificationHistoryStore.getState().dismissEntry(row!.id);
    viewA.history.flushNotificationHistory();

    // Main tells the next view that the row was filed, after A reported it.
    const viewB = await load();
    await viewB.handle({ ...WARNING, fileInbox: false });
    await viewB.handle({ ...WARNING, fileInbox: false, swapUsedPercent: 95, escalated: true });

    expect(viewB.activeRows()).toEqual([]);
    expect(viewB.sidebarNotice()?.reading).toContain("95%");
  });

  it("keeps a dismissed row gone when a later view replays a delivery sent before it was filed", async () => {
    const viewA = await load();
    await viewA.handle(WARNING);
    const [row] = viewA.activeRows();
    viewA.history.useNotificationHistoryStore.getState().dismissEntry(row!.id);
    viewA.history.flushNotificationHistory();

    // B's preload held a delivery that still asked it to file the row.
    const viewB = await load();
    await viewB.handle(WARNING);

    expect(viewB.activeRows()).toEqual([]);
  });

  it("toasts critical once, in the attended view, when a window behind filed the row", async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    const behind = await load();
    await behind.handle(CRITICAL);
    expect(behind.liveToasts()).toEqual([]);
    behind.history.flushNotificationHistory();

    vi.mocked(document.hasFocus).mockReturnValue(true);
    const attended = await load();
    await attended.handle({ ...CRITICAL, fileInbox: false });
    await attended.handle({ ...CRITICAL, fileInbox: false, swapUsedPercent: 92, escalated: true });

    expect(attended.liveToasts().map((n) => n.title)).toEqual(["Critical system memory pressure"]);
    expect(attended.activeRows().map((e) => e.id)).toEqual(behind.activeRows().map((e) => e.id));
  });

  it("raises the notice again in a later view when a new episode opens", async () => {
    const viewA = await load();
    await viewA.handle(WARNING);
    const [row] = viewA.activeRows();
    viewA.history.useNotificationHistoryStore.getState().dismissEntry(row!.id);
    viewA.history.flushNotificationHistory();

    const viewB = await load();
    await viewB.handle({ ...WARNING, fileInbox: false });
    await viewB.handle({ ...NORMAL, episodeId: "episode-1" });
    await viewB.handle({ ...WARNING, episodeId: "episode-2" });

    expect(viewB.activeRows().map((e) => e.title)).toEqual(["High system memory use"]);
  });
});
