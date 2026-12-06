// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type {
  ProcessInventoryClosedProcess,
  ProcessInventorySnapshot,
} from "@shared/types/processes";

const notifyMock = vi.hoisted(() => vi.fn((_payload: unknown) => "notice-1"));
const removeNotificationMock = vi.hoisted(() => vi.fn());
const notifications = vi.hoisted(() => ({
  list: [] as Array<{ id: string; dismissed?: boolean }>,
}));
const getSnapshotMock = vi.hoisted(() => vi.fn());
const view = vi.hoisted(() => ({
  observable: true,
  listener: null as ((observable: boolean) => void) | null,
}));

vi.mock("@/lib/notify", () => ({ notify: notifyMock }));
vi.mock("@/store/notificationStore", () => ({
  useNotificationStore: {
    getState: () => ({
      removeNotification: removeNotificationMock,
      notifications: notifications.list,
    }),
  },
}));
vi.mock("@/clients/processesClient", () => ({
  processesClient: { getSnapshot: getSnapshotMock },
}));
vi.mock("@/lib/viewCacheState", () => ({
  isProjectViewObservable: () => view.observable,
  subscribeProjectViewObservability: (listener: (observable: boolean) => void) => {
    view.listener = listener;
    return () => {
      view.listener = null;
    };
  },
}));

import {
  CLOSED_PROCESS_POLL_MS,
  STUCK_EXITING_NOTICE_KB,
  useClosedTerminalProcessNotice,
} from "../useClosedTerminalProcessNotice";

interface NoticePayload {
  title: string;
  message: string;
  placement: string;
  supersedeKey: string;
  actions: Array<{ label: string; onClick: () => void }>;
}

function exiting(pid: number, memoryKb: number): ProcessInventoryClosedProcess {
  return { ...closed(pid, memoryKb), exiting: true };
}

function closed(pid: number, memoryKb = 1024 * 1024): ProcessInventoryClosedProcess {
  return {
    pid,
    startTime: `start-${pid}`,
    comm: "node",
    memoryKb,
    cpuPercent: 0,
    origin: { kind: "terminal", id: "t", projectId: "p" },
    closedAt: 1,
    projectName: "Cedar",
  };
}

function snapshotWith(processes: ProcessInventoryClosedProcess[]): ProcessInventorySnapshot {
  return {
    terminals: [],
    closedTerminalProcesses: processes,
    cleanup: null,
    plugins: [],
    complete: true,
    samplesAvailable: true,
    // Each poll reads a newer host census, as a live host's would be.
    get sampledAt() {
      return Date.now();
    },
  };
}

async function poll(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOSED_PROCESS_POLL_MS);
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe("useClosedTerminalProcessNotice (#13174)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    view.observable = true;
    view.listener = null;
    notifications.list = [{ id: "notice-1" }];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the first read as a baseline and announces only what appears after it", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();
    expect(notifyMock).not.toHaveBeenCalled();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201), closed(202)]));
    await poll();

    expect(notifyMock).toHaveBeenCalledTimes(1);
    const payload = notifyMock.mock.calls[0]?.[0] as NoticePayload;
    expect(payload.placement).toBe("grid-bar");
    expect(payload.title).toBe("2 processes from closed terminals · ~2.0 GB");
    expect(payload.supersedeKey).toBe("closed-terminal-processes");

    // The same set again is not news.
    await poll();
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("opens the processes view from the notice and clears it", async () => {
    const onView = vi.fn(() => true);
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(onView));
    await settle();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    await poll();

    const payload = notifyMock.mock.calls[0]?.[0] as NoticePayload;
    act(() => payload.actions[0]?.onClick());
    expect(onView).toHaveBeenCalledTimes(1);
    expect(removeNotificationMock).toHaveBeenCalledWith("notice-1");
  });

  it("keeps the notice when the processes view can't open", async () => {
    const onView = vi.fn(() => false);
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(onView));
    await settle();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    await poll();

    const payload = notifyMock.mock.calls[0]?.[0] as NoticePayload;
    act(() => payload.actions[0]?.onClick());
    expect(onView).toHaveBeenCalledTimes(1);
    expect(removeNotificationMock).not.toHaveBeenCalled();
  });

  it("withdraws the notice once nothing from a closed terminal is running", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    await poll();
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    await poll();

    expect(removeNotificationMock).toHaveBeenCalledWith("notice-1");
  });

  it("treats a failed read as no information rather than an empty list", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    await poll();
    getSnapshotMock.mockRejectedValue(new Error("host gone"));
    await poll();

    expect(removeNotificationMock).not.toHaveBeenCalled();
  });

  it("never baselines, announces or withdraws on an incomplete or stale reading", async () => {
    // A partial first reading must not become the baseline...
    getSnapshotMock.mockResolvedValue({ ...snapshotWith([]), complete: false });
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();
    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    await poll();
    expect(notifyMock).not.toHaveBeenCalled();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201), closed(202)]));
    await poll();
    expect(notifyMock).toHaveBeenCalledTimes(1);

    // ...and a failed census hides processes rather than proving them gone.
    getSnapshotMock.mockResolvedValue({ ...snapshotWith([]), samplesAvailable: false });
    await poll();
    expect(removeNotificationMock).not.toHaveBeenCalled();
  });

  it("refreshes a standing notice when some of its processes end", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();

    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201), closed(202)]));
    await poll();
    getSnapshotMock.mockResolvedValue(snapshotWith([closed(202)]));
    await poll();

    expect(notifyMock).toHaveBeenCalledTimes(2);
    expect((notifyMock.mock.calls[1]?.[0] as NoticePayload).title).toBe(
      "1 process from closed terminals · ~1.0 GB"
    );
  });

  describe("processes stuck exiting (#18383)", () => {
    const heavy = STUCK_EXITING_NOTICE_KB / 2;

    it("never announces processes stuck exiting as left running", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(snapshotWith([exiting(14246, 1024)]));
      await poll();

      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("says they're stuck exiting once they hold a lot of memory between them", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(snapshotWith([exiting(14246, heavy - 1)]));
      await poll();
      expect(notifyMock).not.toHaveBeenCalled();

      getSnapshotMock.mockResolvedValue(
        snapshotWith([exiting(14246, heavy - 1), exiting(46726, heavy + 1)])
      );
      await poll();
      // 46726 has been seen exiting once; it isn't stuck yet.
      expect(notifyMock).not.toHaveBeenCalled();

      await poll();

      expect(notifyMock).toHaveBeenCalledTimes(1);
      const payload = notifyMock.mock.calls[0]?.[0] as NoticePayload;
      expect(payload.title).toBe("2 processes stuck exiting · ~1.0 GB");
      expect(payload.message).not.toMatch(/still running/i);
      expect(payload.message).toContain("restart");
    });

    it("never calls a process stuck when one reading caught it on its way out", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(
        snapshotWith([exiting(14246, STUCK_EXITING_NOTICE_KB * 2)])
      );
      await poll();
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      await poll();

      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("never counts a quick re-read as a second sighting", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(
        snapshotWith([exiting(14246, STUCK_EXITING_NOTICE_KB * 2)])
      );
      await poll();
      // The view leaves and comes back: an immediate read of the same state.
      act(() => view.listener?.(false));
      act(() => view.listener?.(true));
      await settle();
      expect(notifyMock).not.toHaveBeenCalled();

      await poll();
      expect(notifyMock).toHaveBeenCalledTimes(1);
    });

    it("announces a heavy process that stops running and stays stuck exiting", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([closed(201, STUCK_EXITING_NOTICE_KB)]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(snapshotWith([exiting(201, STUCK_EXITING_NOTICE_KB)]));
      await poll();
      await poll();

      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect((notifyMock.mock.calls[0]?.[0] as NoticePayload).title).toBe(
        "1 process stuck exiting · ~1.0 GB"
      );
    });

    it("doesn't announce the same stuck processes again after their memory dips and returns", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(snapshotWith([exiting(14246, STUCK_EXITING_NOTICE_KB)]));
      await poll();
      await poll();
      expect(notifyMock).toHaveBeenCalledTimes(1);
      notifications.list = [{ id: "notice-1", dismissed: true }];

      getSnapshotMock.mockResolvedValue(
        snapshotWith([exiting(14246, STUCK_EXITING_NOTICE_KB - 1)])
      );
      await poll();
      getSnapshotMock.mockResolvedValue(snapshotWith([exiting(14246, STUCK_EXITING_NOTICE_KB)]));
      await poll();

      expect(notifyMock).toHaveBeenCalledTimes(1);
    });

    it("withdraws a running notice when its process turns out to be exiting", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(snapshotWith([closed(201, 1024)]));
      await poll();
      expect(notifyMock).toHaveBeenCalledTimes(1);

      getSnapshotMock.mockResolvedValue(snapshotWith([exiting(201, 1024)]));
      await poll();

      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect(removeNotificationMock).toHaveBeenCalledWith("notice-1");
    });

    it("names running and stuck processes apart in one notice", async () => {
      getSnapshotMock.mockResolvedValue(snapshotWith([]));
      renderHook(() => useClosedTerminalProcessNotice(() => true));
      await settle();

      getSnapshotMock.mockResolvedValue(
        snapshotWith([closed(201), exiting(14246, STUCK_EXITING_NOTICE_KB)])
      );
      await poll();
      await poll();

      expect(notifyMock).toHaveBeenCalledTimes(2);
      const payload = notifyMock.mock.calls[1]?.[0] as NoticePayload;
      expect(payload.title).toBe(
        "1 process from closed terminals · ~1.0 GB · 1 process stuck exiting · ~1.0 GB"
      );
      expect(payload.message).toContain("still running");
      expect(payload.message).toContain("stuck exiting");
    });
  });

  it("doesn't bring back a notice the user dismissed when some of its processes end", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();
    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201), closed(202)]));
    await poll();
    expect(notifyMock).toHaveBeenCalledTimes(1);

    notifications.list = [{ id: "notice-1", dismissed: true }];
    getSnapshotMock.mockResolvedValue(snapshotWith([closed(202)]));
    await poll();

    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("withdraws its notice on unmount, since the action targets this badge", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    const { unmount } = renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();
    getSnapshotMock.mockResolvedValue(snapshotWith([closed(201)]));
    await poll();

    unmount();
    expect(removeNotificationMock).toHaveBeenCalledWith("notice-1");
  });

  it("reads nothing while the view can't be seen, and resumes when it can", async () => {
    view.observable = false;
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    renderHook(() => useClosedTerminalProcessNotice(() => true));
    await poll();
    expect(getSnapshotMock).not.toHaveBeenCalled();

    view.observable = true;
    await act(async () => {
      view.listener?.(true);
    });
    await settle();
    expect(getSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it("stops polling on unmount", async () => {
    getSnapshotMock.mockResolvedValue(snapshotWith([]));
    const { unmount } = renderHook(() => useClosedTerminalProcessNotice(() => true));
    await settle();
    unmount();
    getSnapshotMock.mockClear();

    await poll();
    expect(getSnapshotMock).not.toHaveBeenCalled();
  });
});
