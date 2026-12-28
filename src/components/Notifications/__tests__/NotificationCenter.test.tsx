// @vitest-environment jsdom
import {
  render as rtlRender,
  screen,
  waitFor,
  act,
  fireEvent,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import type { NotificationHistoryEntry } from "@/store/slices/notificationHistorySlice";
import { useNotificationHistoryStore } from "@/store/slices/notificationHistorySlice";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { useUIStore } from "@/store/uiStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import * as notifyLib from "@/lib/notify";
import { NotificationCenter } from "../NotificationCenter";
import { useProjectStore } from "@/store/projectStore";
import { usePanelStore } from "@/store/panelStore";
import { setWorktreeIdSetAccessor } from "@/store/storeAccessors";
import { isMac } from "@/lib/platform";
import { APP_SOURCE_LABEL } from "@/lib/notificationSourceLabel";
import { useProjectSettingsStore } from "@/store/projectSettingsStore";
import { TooltipProvider } from "@/components/ui/tooltip";

// The header's icon controls carry real tooltips, which the app mounts under
// App.tsx's provider.
function render(ui: React.ReactElement) {
  return rtlRender(ui, { wrapper: TooltipProvider });
}

async function openHeaderMenu(label: string): Promise<void> {
  const trigger = screen.getByLabelText(label);
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0 });
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger);
  });
}

const dispatchMock = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));
const getMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock, get: getMock },
}));

vi.mock("@/lib/notify", async (importActual) => {
  // Preserve the real EVENT_POLICY / EVENT_KIND_* constants — the notification
  // center's effective-state summary reads them — while stubbing the
  // side-effecting functions the tests assert against.
  const actual = await importActual<typeof import("@/lib/notify")>();
  return {
    ...actual,
    isSilenceableEventKind: vi.fn(
      (v: string | undefined) =>
        v === "completed" ||
        v === "waiting" ||
        v === "workingPulse" ||
        v === "uiFeedback" ||
        v === "systemMemory"
    ),
    muteForDuration: vi.fn(),
    muteUntilNextMorning: vi.fn().mockReturnValue(Date.now() + 3600_000),
    notify: vi.fn(),
    setSessionQuietUntil: vi.fn(),
  };
});

const worktreeStoreMock = vi.hoisted(() => ({
  worktrees: new Map<string, { worktreeId: string; name: string }>(),
}));
vi.mock("@/hooks/useWorktreeStore", () => ({
  useWorktreeStore: <T,>(selector: (state: typeof worktreeStoreMock) => T) =>
    selector(worktreeStoreMock),
  useWorktreeStoreOptional: <T,>(selector: (state: typeof worktreeStoreMock) => T) =>
    selector(worktreeStoreMock),
}));

// The inbox list renders ScrollShadow, which constructs a ResizeObserver; jsdom
// has none. Targets are tracked so a test can only fire a resize for an element
// the hook actually observes — a real observer left watching a detached node
// stays silent, and that is the failure the stable list wrapper guards against.
let resizeObservers: MockResizeObserver[] = [];
class MockResizeObserver implements ResizeObserver {
  readonly targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) {
    resizeObservers.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
}
vi.stubGlobal("ResizeObserver", MockResizeObserver);

let entryCounter = 0;

function makeEntry(overrides: Partial<NotificationHistoryEntry> = {}): NotificationHistoryEntry {
  return {
    id: `entry-${++entryCounter}`,
    type: "info",
    message: "Notification message",
    timestamp: Date.now(),
    seenAsToast: true,
    summarized: false,
    countable: true,
    archivedAt: null,
    ...overrides,
  };
}

function setEntries(entries: NotificationHistoryEntry[]) {
  const unreadCount = entries.filter(
    (e) => !e.seenAsToast && e.countable !== false && !e.archivedAt
  ).length;
  useNotificationHistoryStore.setState({ entries, unreadCount });
}

beforeEach(() => {
  resizeObservers = [];
  useNotificationHistoryStore.getState().clearAll();
  useNotificationSettingsStore.setState({
    enabled: true,
    completedEnabled: true,
    waitingEnabled: true,
    workingPulseEnabled: false,
    uiFeedbackSoundEnabled: false,
    quietUntil: 0,
    quietHoursEnabled: false,
    quietHoursStartMin: 22 * 60,
    quietHoursEndMin: 8 * 60,
    quietHoursWeekdays: [],
    groupByContext: false,
  });
  useUIStore.setState({
    notificationCenterOpen: false,
    lastNotificationCenterClosedAt: 0,
  });
  worktreeStoreMock.worktrees.clear();
  usePanelStore.setState({ panelsById: {}, focusedId: null } as never);
  useProjectStore.setState({ projects: [], currentProject: null });
  dispatchMock.mockClear();
  getMock.mockReturnValue(null);
  vi.mocked(notifyLib.muteForDuration).mockClear();
  vi.mocked(notifyLib.muteUntilNextMorning).mockClear();
  vi.mocked(notifyLib.notify).mockClear();
  vi.mocked(notifyLib.setSessionQuietUntil).mockClear();
});

describe("NotificationThread worst severity", () => {
  it("shows error icon for thread with [error, success] entries", async () => {
    const correlationId = "thread-1";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "error-entry",
        type: "error",
        message: "Failed to deploy",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry",
        type: "success",
        message: "Deploy successful",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    // Worst severity (error) disagrees with the latest entry (success), so the
    // preview is prefixed to flag the icon/text divergence.
    await waitFor(() => {
      expect(screen.queryAllByText("Latest: Deploy successful").length).toBeGreaterThan(0);
    });

    const errorIcon = container.querySelector(".text-status-error");
    expect(errorIcon).toBeTruthy();
  });

  it("shows error icon for thread with [info, warning, error] entries", async () => {
    const correlationId = "thread-2";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "info-entry",
        type: "info",
        message: "Starting build",
        correlationId,
        timestamp: Date.now() - 3000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "warning-entry",
        type: "warning",
        message: "Slow dependency",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "error-entry",
        type: "error",
        message: "Build failed",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryAllByText("Build failed").length).toBeGreaterThan(0);
    });

    const errorIcon = container.querySelector(".text-status-error");
    expect(errorIcon).toBeTruthy();
  });

  it("shows warning icon for thread with [success, warning, info] entries", async () => {
    const correlationId = "thread-3";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry",
        type: "success",
        message: "Step 1 complete",
        correlationId,
        timestamp: Date.now() - 3000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "info-entry",
        type: "info",
        message: "Step 2 complete",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "warning-entry",
        type: "warning",
        message: "Lint warnings found",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryAllByText("Lint warnings found").length).toBeGreaterThan(0);
    });

    const warningIcon = container.querySelector(".text-status-warning");
    expect(warningIcon).toBeTruthy();
  });

  it("shows info icon for thread with [success, success, info] entries", async () => {
    const correlationId = "thread-4";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry-1",
        type: "success",
        message: "Part 1 done",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry-2",
        type: "success",
        message: "Part 2 done",
        correlationId,
        timestamp: Date.now() - 1500,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "info-entry",
        type: "info",
        message: "Build complete",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryByText("Build complete")).toBeTruthy();
    });

    const infoIcon = container.querySelector(".text-status-info");
    expect(infoIcon).toBeTruthy();
  });

  it("shows success icon for thread with all success entries", async () => {
    const correlationId = "thread-5";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry-1",
        type: "success",
        message: "Step 1 done",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry-2",
        type: "success",
        message: "Step 2 done",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryByText("Step 2 done")).toBeTruthy();
    });

    const successIcon = container.querySelector(".text-status-success");
    expect(successIcon).toBeTruthy();
  });
});

describe("NotificationThread with single entry", () => {
  it("displays single-entry notification without thread count", async () => {
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "solo-entry",
        type: "error",
        message: "Single error",
        correlationId: "solo-1",
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryAllByText("Single error").length).toBeGreaterThan(0);
    });

    expect(screen.queryByText(/events$/)).toBeNull();
  });
});

describe("NotificationThread message content", () => {
  it("prefixes the preview with 'Latest:' when worst severity disagrees with the latest entry", async () => {
    const correlationId = "thread-6";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "error-entry",
        type: "error",
        message: "Build failed",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "success-entry",
        type: "success",
        message: "Build retried and succeeded",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryAllByText("Latest: Build retried and succeeded").length).toBeGreaterThan(
        0
      );
    });
    expect(screen.queryByText("Build retried and succeeded")).toBeNull();
  });

  it("omits the 'Latest:' prefix when the latest entry already matches the worst severity", async () => {
    const correlationId = "thread-7";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "error-entry-1",
        type: "error",
        message: "Build failed",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "error-entry-2",
        type: "error",
        message: "Build failed again",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryAllByText("Build failed again").length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("Latest: Build failed again")).toBeNull();
  });
});

describe("NotificationCenter pause menu", () => {
  it("opens a Pause menu and routes 'For 1 hour' to muteForDuration without dispatching settings", async () => {
    render(<NotificationCenter open onClose={() => {}} />);
    const trigger = screen.getByLabelText("Pause notifications");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });

    const oneHour = screen.getByText("For 1 hour");
    await act(async () => {
      fireEvent.click(oneHour);
    });

    expect(vi.mocked(notifyLib.muteForDuration)).toHaveBeenCalledWith(60 * 60 * 1000);
    expect(vi.mocked(notifyLib.notify)).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("routes the morning mute option to muteUntilNextMorning", async () => {
    render(<NotificationCenter open onClose={() => {}} />);
    const trigger = screen.getByLabelText("Pause notifications");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });

    // Label is locale-formatted (e.g. "Until 8:00 AM" or "Until 08:00") — match the prefix.
    await act(async () => {
      fireEvent.click(screen.getByText(/^Until \d{1,2}:00/));
    });

    expect(vi.mocked(notifyLib.muteUntilNextMorning)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyLib.notify)).not.toHaveBeenCalled();
  });

  it("dispatches notification settings tab from the overflow menu", async () => {
    const onClose = vi.fn();
    render(<NotificationCenter open onClose={onClose} />);
    await openHeaderMenu("More notification actions");

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Notification settings"));
    });

    expect(onClose).toHaveBeenCalled();
    expect(dispatchMock).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "notifications" },
      { source: "user" }
    );
  });

  it("routes 'Schedule quiet hours…' to the notification settings tab", async () => {
    const onClose = vi.fn();
    render(<NotificationCenter open onClose={onClose} />);
    await openHeaderMenu("Pause notifications");

    // One route to settings per menu: the pause menu used to offer both
    // "Custom…" and "Notification settings…", and both went to the same tab.
    expect(screen.queryByText("Custom…")).toBeNull();
    expect(screen.queryByLabelText("Notification settings")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByText("Schedule quiet hours…"));
    });

    expect(onClose).toHaveBeenCalled();
    expect(dispatchMock).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "notifications" },
      { source: "user" }
    );
  });
});

describe("NotificationCenter muted pill", () => {
  it("does not render the pill when neither session nor scheduled mute is active", () => {
    render(<NotificationCenter open onClose={() => {}} />);
    expect(screen.queryByTestId("notification-muted-pill")).toBeNull();
  });

  it("names OS Do Not Disturb beside a session mute rather than hiding it", () => {
    useNotificationSettingsStore.setState({
      quietUntil: Date.now() + 60 * 60 * 1000,
      osDndActive: true,
    });
    try {
      render(<NotificationCenter open onClose={() => {}} />);
      const pill = screen.getByTestId("notification-muted-pill");
      expect(pill.textContent).toContain("Paused until");
      expect(pill.textContent).toContain("OS Do Not Disturb is active");
    } finally {
      useNotificationSettingsStore.setState({ osDndActive: undefined });
    }
  });

  it("renders a session-mute pill with formatted end time and a Resume button", () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({ quietUntil: until });

    render(<NotificationCenter open onClose={() => {}} />);

    const pill = screen.getByTestId("notification-muted-pill");
    expect(pill).toBeTruthy();
    expect(pill.textContent).toMatch(/Paused until /);
    const resume = screen.getByLabelText("Resume notifications");
    expect(resume).toBeTruthy();
    expect(resume.textContent).toBe("Resume");
    expect(resume.querySelector("svg")).toBeNull();
  });

  it("clears only the session mute (not persistent quiet hours) when ✕ is clicked", () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({
      quietUntil: until,
      quietHoursEnabled: true,
    });

    render(<NotificationCenter open onClose={() => {}} />);
    fireEvent.click(screen.getByLabelText("Resume notifications"));

    expect(vi.mocked(notifyLib.setSessionQuietUntil)).toHaveBeenCalledWith(0);
    // Persistent setting must not be touched.
    expect(useNotificationSettingsStore.getState().quietHoursEnabled).toBe(true);
  });

  it("clears the pill automatically when session mute expires", () => {
    vi.useFakeTimers();
    try {
      const until = Date.now() + 500;
      useNotificationSettingsStore.setState({ quietUntil: until });

      render(<NotificationCenter open onClose={() => {}} />);
      expect(screen.queryByTestId("notification-muted-pill")).toBeTruthy();

      act(() => {
        // Roll past the expiry; tick effect schedules a re-render at quietUntil + 50ms.
        vi.advanceTimersByTime(700);
      });

      expect(screen.queryByTestId("notification-muted-pill")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("when both session and scheduled mute are active, ✕ clears session only and the pill persists as 'Quiet hours'", () => {
    const fixedNow = new Date();
    fixedNow.setHours(2, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      useNotificationSettingsStore.setState({
        quietUntil: fixedNow.getTime() + 60 * 60 * 1000,
        quietHoursEnabled: true,
        quietHoursStartMin: 22 * 60,
        quietHoursEndMin: 8 * 60,
        quietHoursWeekdays: [],
      });

      render(<NotificationCenter open onClose={() => {}} />);
      // Before Resume, the strip already says the schedule outlasts the mute.
      expect(screen.getByTestId("notification-muted-pill").textContent).toContain(
        "Quiet hours continue until"
      );
      const resume = screen.getByLabelText("Resume notifications");

      act(() => {
        // Simulate setSessionQuietUntil clearing the reactive store like the real impl does.
        vi.mocked(notifyLib.setSessionQuietUntil).mockImplementation((ts: number) => {
          useNotificationSettingsStore.getState().setQuietUntil(ts);
        });
        fireEvent.click(resume);
      });

      expect(vi.mocked(notifyLib.setSessionQuietUntil)).toHaveBeenCalledWith(0);
      const pill = screen.getByTestId("notification-muted-pill");
      expect(pill.textContent).toContain("Quiet hours");
      expect(pill.textContent).not.toContain("continue until");
      expect(screen.queryByLabelText("Resume notifications")).toBeNull();
      expect(useNotificationSettingsStore.getState().quietHoursEnabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leads the muted pill with a 'what will fire' hero line naming only what breaks through", () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({ quietUntil: until });

    render(<NotificationCenter open onClose={() => {}} />);

    const pill = screen.getByTestId("notification-muted-pill");
    // Session mute holds active kinds; waiting pages through (OS layer) and the
    // time-sensitive System kind toasts.
    expect(pill.textContent).toContain("Will interrupt you: Waiting, System");
    // Provenance line is preserved alongside the hero summary.
    expect(pill.textContent).toMatch(/Paused until /);
  });

  it("reads 'Nothing will interrupt you' when notifications are globally off during a mute", () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({ quietUntil: until, enabled: false });

    render(<NotificationCenter open onClose={() => {}} />);

    const pill = screen.getByTestId("notification-muted-pill");
    expect(pill.textContent).toContain("Nothing will interrupt you right now");
    expect(pill.textContent).not.toContain("Will interrupt you:");
  });

  it("lists only the kinds the user switched off, not shipping defaults or sound kinds", () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({
      quietUntil: until,
      completedEnabled: false,
      waitingEnabled: false,
      workingPulseEnabled: false,
      uiFeedbackSoundEnabled: false,
    });

    render(<NotificationCenter open onClose={() => {}} />);

    const pill = screen.getByTestId("notification-muted-pill");
    // Finished ships off, so it being off is nobody's choice and isn't listed.
    expect(pill.textContent).toContain("Off: Waiting");
    expect(pill.textContent).not.toContain("Finished");
    expect(pill.textContent).not.toContain("Working pulse");
    expect(pill.textContent).not.toContain("UI sounds");
  });

  it("says memory notices are off, with nothing muted, and leads to where they come back (#18584)", () => {
    useNotificationSettingsStore.setState({ systemMemoryEnabled: false });
    try {
      render(<NotificationCenter open onClose={() => {}} />);

      const pill = screen.getByTestId("notification-muted-pill");
      expect(pill.textContent).toContain("Off: Memory");
      expect(within(pill).getByRole("button", { name: "Manage" })).toBeTruthy();
    } finally {
      useNotificationSettingsStore.setState({ systemMemoryEnabled: true });
    }
  });

  it("does not list off-by-default sound kinds as switched off", () => {
    const until = Date.now() + 60 * 60 * 1000;
    // Sound kinds default off — they are preferences, not user-silenced notifications.
    useNotificationSettingsStore.setState({
      quietUntil: until,
      workingPulseEnabled: false,
      uiFeedbackSoundEnabled: false,
    });

    render(<NotificationCenter open onClose={() => {}} />);

    const pill = screen.getByTestId("notification-muted-pill");
    expect(pill.textContent).not.toContain("Off:");
  });

  it("renders a scheduled-only pill without a Resume ✕ button", () => {
    // Window: 22:00 → 08:00 with 'now' fixed inside the window.
    const fixedNow = new Date();
    fixedNow.setHours(2, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      useNotificationSettingsStore.setState({
        quietHoursEnabled: true,
        quietHoursStartMin: 22 * 60,
        quietHoursEndMin: 8 * 60,
        quietHoursWeekdays: [],
      });

      render(<NotificationCenter open onClose={() => {}} />);

      const pill = screen.getByTestId("notification-muted-pill");
      expect(pill.textContent).toContain("Quiet hours");
      expect(screen.queryByLabelText("Resume notifications")).toBeNull();
      // Nothing to resume, but the schedule is one click from here.
      expect(within(pill).getByRole("button", { name: "Manage" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("NotificationThread visual treatment", () => {
  it("marks a thread with its count, not a leading rail or an accent edge", async () => {
    const correlationId = "thread-rail";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "rail-entry-1",
        type: "info",
        message: "Step 1",
        correlationId,
        timestamp: Date.now() - 2000,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "rail-entry-2",
        type: "info",
        message: "Step 2",
        correlationId,
        timestamp: Date.now() - 1000,
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryByText("Step 2")).toBeTruthy();
    });

    const wrapper = screen.getByTestId("notification-thread");

    // The count badge is the thread's mark. The old tint rail was a second
    // signal beside it, sat in the gutter the unread dot now uses, and under
    // forced colours turned into a heavy bar that read as a selection.
    expect(wrapper.querySelector("[data-notification-thread-rail]")).toBeNull();
    expect(wrapper.querySelector('[data-notification-count="true"]')?.textContent).toContain(
      "2 events"
    );
    expect(wrapper.className).not.toMatch(/border-l/);

    // Accent restraint: a thread is membership, never the accent signal.
    expect(wrapper.className).not.toMatch(/border-(?:daintree-accent|accent-primary)(?![\w-])/);
    expect(wrapper.className).not.toMatch(/bg-(?:daintree-accent|accent-primary)(?![\w-])/);
  });

  it("does not render the thread rail wrapper for solo entries", async () => {
    setEntries([makeEntry({ message: "Solo" })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.queryByText("Solo")).toBeTruthy();
    });

    expect(screen.queryByTestId("notification-thread")).toBeNull();
  });
});

describe("NotificationThread — dismiss removes entire thread", () => {
  it("removes all entries in a multi-entry thread with one X click", async () => {
    const correlationId = "thread-dismiss";
    useNotificationHistoryStore.getState().addEntry({
      ...makeEntry({
        id: "first",
        type: "info",
        message: "Build failed",
        correlationId,
        timestamp: Date.now() - 2000,
      }),
      seenAsToast: true,
    });
    useNotificationHistoryStore.getState().addEntry({
      ...makeEntry({
        id: "second",
        type: "info",
        message: "Build retried",
        correlationId,
        timestamp: Date.now() - 1000,
      }),
      seenAsToast: true,
    });

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("notification-thread")).toBeTruthy();
    });

    const thread = screen.getByTestId("notification-thread");
    const dismissButton = within(thread).getByLabelText(/^Dismiss /);
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    expect(screen.queryByTestId("notification-thread")).toBeNull();
    expect(useNotificationHistoryStore.getState().entries).toHaveLength(0);
  });

  it("does not remove entries with a different correlationId", async () => {
    const correlationId = "thread-dismiss-2";
    useNotificationHistoryStore.getState().addEntry({
      ...makeEntry({
        id: "first",
        type: "info",
        message: "Build failed",
        correlationId,
        timestamp: Date.now() - 2000,
      }),
      seenAsToast: true,
    });
    useNotificationHistoryStore.getState().addEntry({
      ...makeEntry({
        id: "second",
        type: "info",
        message: "Build retried",
        correlationId,
        timestamp: Date.now() - 1000,
      }),
      seenAsToast: true,
    });
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "solo",
        type: "info",
        message: "Unrelated notification",
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("notification-thread")).toBeTruthy();
    });

    const thread = screen.getByTestId("notification-thread");
    const dismissButton = within(thread).getByLabelText(/^Dismiss /);
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    expect(screen.queryByTestId("notification-thread")).toBeNull();
    expect(useNotificationHistoryStore.getState().entries).toHaveLength(1);
    expect(useNotificationHistoryStore.getState().entries[0]!.message).toBe(
      "Unrelated notification"
    );
  });

  it("updates unreadCount correctly when thread entries are dismissed", async () => {
    const correlationId = "thread-dismiss-3";
    useNotificationHistoryStore.getState().addEntry({
      ...makeEntry({
        type: "info",
        message: "Error 1",
        correlationId,
      }),
      seenAsToast: false,
    });
    useNotificationHistoryStore.getState().addEntry({
      ...makeEntry({
        id: "test-2",
        type: "info",
        message: "Error 2",
        correlationId,
      }),
      seenAsToast: true,
    });

    expect(useNotificationHistoryStore.getState().unreadCount).toBe(1);

    render(<NotificationCenter open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("notification-thread")).toBeTruthy();
    });

    const thread = screen.getByTestId("notification-thread");
    const dismissButton = within(thread).getByLabelText(/^Dismiss /);
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    expect(useNotificationHistoryStore.getState().unreadCount).toBe(0);
  });
});

describe("NotificationCenter empty state — zero data", () => {
  it("renders a compact zero-data empty state without inline guidance or a settings link", () => {
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.getByText("No notifications yet")).toBeTruthy();
    // Settings live in the header pause menu, so the empty state stays compact —
    // no inline guidance or duplicate "Notification settings" link.
    expect(screen.queryByText(/Notifications appear here/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Notification settings" })).toBeNull();
  });

  it("does not render the description on the user-cleared empty state", async () => {
    setEntries([makeEntry({ seenAsToast: true })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const unreadButton = screen.getByText("Unread");
    await act(async () => {
      fireEvent.click(unreadButton);
    });

    expect(screen.getByText("You're all caught up")).toBeTruthy();
    expect(screen.queryByText(/Notifications appear here/)).toBeNull();
  });
});

describe("NotificationCenter empty state — muted", () => {
  it("renders the muted empty state, leaving the resume time to the strip, when session mute is active and inbox is empty", () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({ quietUntil: until });

    render(<NotificationCenter open onClose={vi.fn()} />);

    const emptyState = screen.getByTestId("notification-muted-empty-state");
    expect(emptyState).toBeTruthy();
    // The strip says paused; the body only says the inbox is empty.
    expect(within(emptyState).getByText("No notifications yet")).toBeTruthy();
    expect(within(emptyState).queryByText("Notifications paused")).toBeNull();
    expect(screen.getByTestId("notification-muted-pill").textContent).toMatch(/Paused until /);
    expect(emptyState.textContent).not.toMatch(/until/);
    expect(screen.queryByText(/Notifications appear here/)).toBeNull();
    // No duplicate Resume affordance inside the empty state — header pill owns it.
    expect(within(emptyState).queryByLabelText("Resume notifications")).toBeNull();
  });

  it("names quiet hours and their end in the strip when only scheduled quiet hours are active", () => {
    const fixedNow = new Date();
    fixedNow.setHours(2, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      useNotificationSettingsStore.setState({
        quietHoursEnabled: true,
        quietHoursStartMin: 22 * 60,
        quietHoursEndMin: 8 * 60,
        quietHoursWeekdays: [],
      });

      render(<NotificationCenter open onClose={vi.fn()} />);

      const emptyState = screen.getByTestId("notification-muted-empty-state");
      expect(within(emptyState).getByText("No notifications yet")).toBeTruthy();
      const end = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
        new Date(new Date(fixedNow).setHours(8, 0, 0, 0))
      );
      expect(screen.getByTestId("notification-muted-pill").textContent).toContain(
        `Quiet hours until ${end}`
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the later quiet-hours end in the strip when session and scheduled mutes overlap", () => {
    const fixedNow = new Date();
    fixedNow.setHours(2, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      // Session expires at 03:00, scheduled quiet hours end at 08:00 — notifications
      // do not actually resume until 08:00, so the strip must say so too.
      useNotificationSettingsStore.setState({
        quietUntil: fixedNow.getTime() + 60 * 60 * 1000,
        quietHoursEnabled: true,
        quietHoursStartMin: 22 * 60,
        quietHoursEndMin: 8 * 60,
        quietHoursWeekdays: [],
      });

      render(<NotificationCenter open onClose={vi.fn()} />);

      expect(screen.getByTestId("notification-muted-empty-state")).toBeTruthy();
      const end = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
        new Date(new Date(fixedNow).setHours(8, 0, 0, 0))
      );
      expect(screen.getByTestId("notification-muted-pill").textContent).toContain(
        `Quiet hours continue until ${end}`
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls through to the zero-data empty state when scheduled quiet hours are enabled but the current time is outside the window", () => {
    const fixedNow = new Date();
    fixedNow.setHours(12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      useNotificationSettingsStore.setState({
        quietHoursEnabled: true,
        quietHoursStartMin: 22 * 60,
        quietHoursEndMin: 8 * 60,
        quietHoursWeekdays: [],
      });

      render(<NotificationCenter open onClose={vi.fn()} />);

      expect(screen.queryByTestId("notification-muted-empty-state")).toBeNull();
      expect(screen.getByText("No notifications yet")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefers the user-cleared empty state over the muted empty state when filter=unread and entries exist", async () => {
    const until = Date.now() + 60 * 60 * 1000;
    useNotificationSettingsStore.setState({ quietUntil: until });
    setEntries([makeEntry({ seenAsToast: true })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const unreadButton = screen.getByText("Unread");
    await act(async () => {
      fireEvent.click(unreadButton);
    });

    expect(screen.getByText("You're all caught up")).toBeTruthy();
    expect(screen.queryByTestId("notification-muted-empty-state")).toBeNull();
  });
});

describe("NotificationCenter overflow menu", () => {
  it("keeps settings reachable with an empty inbox but offers nothing to clear", async () => {
    render(<NotificationCenter open onClose={() => {}} />);
    await openHeaderMenu("More notification actions");
    expect(screen.getByLabelText("Notification settings")).toBeTruthy();
    expect(screen.queryByText("Clear all…")).toBeNull();
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
  });

  it("never opens onto a lone item once there is history", async () => {
    setEntries([makeEntry()]);
    render(<NotificationCenter open onClose={() => {}} />);
    await openHeaderMenu("More notification actions");
    const items =
      screen.getAllByRole("menuitem").length + screen.queryAllByRole("menuitemcheckbox").length;
    expect(items).toBeGreaterThan(1);
  });

  it("confirms before clearing, and only clears once confirmed", async () => {
    const callOrder: string[] = [];
    const originalClearAll = useNotificationHistoryStore.getState().clearAll;
    const clearAllSpy = vi.fn(() => {
      callOrder.push("clearAll");
      originalClearAll();
    });
    useNotificationHistoryStore.setState({ clearAll: clearAllSpy });

    setEntries([makeEntry(), makeEntry({ id: "entry-2" })]);
    const onClose = vi.fn(() => {
      callOrder.push("onClose");
    });
    render(<NotificationCenter open onClose={onClose} />);

    const trigger = screen.getByLabelText("More notification actions");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });

    const clearItem = screen.getByText("Clear all…");
    await act(async () => {
      fireEvent.click(clearItem);
    });

    // Selecting the menu item must NOT destroy anything. `clearAll` empties
    // active, archived and snoozed entries at once, regardless of the tab in
    // view, and persists that — a D1 local-irreversible action, which
    // docs/architecture/destructive-action-safeguards.md requires to be gated
    // behind a ConfirmDialog with a verb-noun button (#12061).
    expect(clearAllSpy).not.toHaveBeenCalled();
    expect(useNotificationHistoryStore.getState().entries).toHaveLength(2);
    expect(onClose).not.toHaveBeenCalled();

    // The confirm has to name the real scope. A count alone would not warn
    // someone standing on the Archived tab that this reaches past it.
    const confirmButton = screen.getByRole("button", { name: "Clear notifications" });
    expect(screen.getByText(/Clear all notifications\?/)).toBeTruthy();
    expect(screen.getByText(/every tab/i)).toBeTruthy();

    await act(async () => {
      fireEvent.click(confirmButton);
    });

    expect(useNotificationHistoryStore.getState().entries).toHaveLength(0);
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(0);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["clearAll", "onClose"]);
  });

  it("keeps Clear all's confirm up when a row action finishes under it (#16937)", async () => {
    getMock.mockReturnValue({ enabled: true });
    useUIStore.setState({ notificationCenterOpen: true });
    let settle!: (result: unknown) => void;
    dispatchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        })
    );
    setEntries([
      makeEntry({
        id: "a",
        message: "Has action",
        actions: [{ actionId: "test.action", label: "Retry" }],
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    const trigger = screen.getByLabelText("More notification actions");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Clear all…"));
    });
    expect(useUIStore.getState().notificationCenterOpen).toBe(true);

    await act(async () => {
      settle({ ok: true });
    });
    expect(useUIStore.getState().notificationCenterOpen).toBe(true);
    expect(screen.getByRole("button", { name: "Clear notifications" })).toBeTruthy();
  });

  it("leaves the history intact when the clear confirm is dismissed", async () => {
    setEntries([makeEntry(), makeEntry({ id: "entry-keep" })]);
    render(<NotificationCenter open onClose={vi.fn()} />);

    const trigger = screen.getByLabelText("More notification actions");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Clear all…"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    });

    expect(useNotificationHistoryStore.getState().entries).toHaveLength(2);
  });
});

describe("NotificationCenter — Needs attention pinned section", () => {
  it("does not render the section when there are no unread error/warning entries", () => {
    setEntries([
      makeEntry({ type: "info", message: "An info", seenAsToast: false }),
      makeEntry({ id: "entry-99", type: "success", message: "A success", seenAsToast: false }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("needs-attention-section")).toBeNull();
  });

  it("does not render the section when severe entries are already read", () => {
    setEntries([
      makeEntry({ type: "error", message: "Old failure", seenAsToast: true }),
      makeEntry({ id: "entry-2", type: "warning", message: "Old warning", seenAsToast: true }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("needs-attention-section")).toBeNull();
  });

  it("draws a pinned error once, in the rail, with no list section left under it", () => {
    setEntries([makeEntry({ type: "error", message: "Build failed", seenAsToast: false })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const pinned = screen.getByTestId("needs-attention-section");
    expect(within(pinned).getByText("Needs attention")).toBeTruthy();
    expect(screen.queryAllByText("Build failed").length).toBe(1);
    expect(within(pinned).queryAllByText("Build failed").length).toBe(1);
    expect(screen.queryByTestId("chrono-section")).toBeNull();
  });

  it("labels the rest of the inbox as such whenever the pinned rail sits above it", () => {
    // The rail takes its rows out of the list, so under it the list is what's
    // left, and says so; pinned rows never appear in it again.
    setEntries([
      makeEntry({ type: "error", message: "Build failed", seenAsToast: false }),
      makeEntry({ id: "entry-2", type: "info", message: "Token saved", seenAsToast: true }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const chrono = screen.getByTestId("chrono-section");
    expect(within(chrono).getByText("Everything else")).toBeTruthy();
    expect(within(chrono).getByText("Token saved")).toBeTruthy();
    expect(within(chrono).queryByText("Build failed")).toBeNull();
  });

  it("leaves the chronological list unlabelled when nothing is pinned above it", () => {
    // No rail, nothing to disambiguate, so the header would be chrome for its
    // own sake — the panel already says what it is.
    setEntries([makeEntry({ type: "info", message: "Token saved", seenAsToast: true })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.queryByTestId("needs-attention-section")).toBeNull();
    const chrono = screen.getByTestId("chrono-section");
    expect(within(chrono).queryByText("All notifications")).toBeNull();
  });

  it("shows a '+N more below' note when severe unread threads exceed the pinned cap", async () => {
    const baseT = Date.now();
    setEntries(
      Array.from({ length: 7 }, (_, i) =>
        makeEntry({
          id: `failure-${i}`,
          type: "error",
          message: `Failure ${i}`,
          timestamp: baseT - i,
          seenAsToast: false,
        })
      )
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    // Every thread past the cap is acknowledged, not silently dropped, and
    // "below" is literally true — the overflowed ones stay in the list.
    const pinnedNames = () =>
      within(screen.getByTestId("needs-attention-section"))
        .getAllByText(/^Failure \d$/)
        .map((m) => m.textContent);
    const overflowed = Array.from({ length: 7 }, (_, i) => `Failure ${i}`).filter(
      (name) => !pinnedNames().includes(name)
    );
    expect(overflowed.length).toBeGreaterThan(0);
    expect(screen.getByTestId("needs-attention-overflow").textContent).toBe(
      `+${overflowed.length} more below`
    );
    const chrono = screen.getByTestId("chrono-section");
    for (const name of overflowed) expect(within(chrono).getByText(name)).toBeTruthy();

    // The pinned rail is computed from the global unread set, so the note
    // (and the reachable rows) survive switching to the Unread filter.
    await act(async () => {
      fireEvent.click(screen.getByText("Unread"));
    });
    expect(screen.getByTestId("needs-attention-overflow").textContent).toBe(
      `+${overflowed.length} more below`
    );
    expect(within(screen.getByTestId("chrono-section")).getByText("Failure 6")).toBeTruthy();
  });

  it("stops pinning an unread error from weeks ago but keeps it in All and Unread", async () => {
    setEntries([
      makeEntry({ type: "warning", message: "Token expiring", seenAsToast: false }),
      makeEntry({
        type: "error",
        message: "September failure",
        timestamp: Date.now() - 40 * 24 * 60 * 60 * 1000,
        seenAsToast: false,
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const pinned = () => screen.getByTestId("needs-attention-section");
    expect(within(pinned()).queryByText("September failure")).toBeNull();
    expect(within(pinned()).getByText("Token expiring")).toBeTruthy();
    expect(screen.queryByTestId("needs-attention-overflow")).toBeNull();
    expect(
      within(screen.getByTestId("chrono-section")).getByText("September failure")
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("Unread"));
    });
    expect(within(pinned()).queryByText("September failure")).toBeNull();
    expect(
      within(screen.getByTestId("chrono-section")).getByText("September failure")
    ).toBeTruthy();
  });

  it("drops a thread from the rail when it ages out while the inbox stays open", () => {
    vi.useFakeTimers();
    try {
      const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
      setEntries([
        makeEntry({ type: "warning", message: "Token expiring", seenAsToast: false }),
        makeEntry({
          type: "error",
          message: "Yesterday's failure",
          timestamp: dayAgo + 90_000,
          seenAsToast: false,
        }),
      ]);

      render(<NotificationCenter open onClose={vi.fn()} />);
      const pinned = () => screen.getByTestId("needs-attention-section");
      expect(within(pinned()).getByText("Yesterday's failure")).toBeTruthy();

      // Nothing in history changes and no quiet-hours tick is running: the
      // rail's own wake-up is the only thing that can move it, and switching
      // tabs on the way must not push that wake-up back.
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      act(() => {
        fireEvent.click(screen.getByText("Unread"));
      });
      act(() => {
        vi.advanceTimersByTime(31_000);
      });
      expect(within(pinned()).queryByText("Yesterday's failure")).toBeNull();
      expect(within(pinned()).getByText("Token expiring")).toBeTruthy();
      expect(
        within(screen.getByTestId("chrono-section")).getByText("Yesterday's failure")
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes a snooze that ended before it opened, so the unread count matches its rows", () => {
    setEntries([
      makeEntry({
        type: "error",
        message: "Overdue wake",
        correlationId: "overdue-thread",
        seenAsToast: false,
      }),
    ]);
    // Mounted but closed, as during the exit animation of a reopen.
    const { rerender } = render(<NotificationCenter open={false} onClose={vi.fn()} />);
    const overdue = { "overdue-thread": Date.now() - 1000 };
    act(() => {
      useNotificationHistoryStore.setState({ snoozedThreads: overdue, unreadCount: 0 });
    });
    expect(useNotificationHistoryStore.getState().snoozedThreads).toEqual(overdue);

    rerender(<NotificationCenter open onClose={vi.fn()} />);

    expect(useNotificationHistoryStore.getState().snoozedThreads).toEqual({});
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(1);
  });

  it("offers the Snoozed tab only while a row stands behind a snooze", () => {
    setEntries([makeEntry({ message: "Plain" })]);
    useNotificationHistoryStore.setState({
      snoozedThreads: { orphan: Date.now() + 10 * 60_000 },
    });

    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByRole("radio", { name: "Snoozed" })).toBeNull();

    // Archived rows live in Archived, so one behind a snooze doesn't earn the tab.
    act(() => {
      setEntries([
        makeEntry({ message: "Plain" }),
        makeEntry({ message: "Done", correlationId: "orphan", archivedAt: Date.now() }),
      ]);
    });
    expect(screen.queryByRole("radio", { name: "Snoozed" })).toBeNull();

    act(() => {
      setEntries([
        makeEntry({ message: "Plain" }),
        makeEntry({ message: "Held back", correlationId: "orphan", seenAsToast: false }),
      ]);
    });
    expect(screen.getByRole("radio", { name: "Snoozed" })).toBeTruthy();
  });

  it("leaves a Snoozed tab whose row is gone even when the snooze key outlives it", () => {
    setEntries([
      makeEntry({ message: "Plain" }),
      makeEntry({ message: "Held back", correlationId: "thread", seenAsToast: false }),
    ]);
    useNotificationHistoryStore.setState({
      snoozedThreads: { thread: Date.now() + 10 * 60_000 },
    });

    render(<NotificationCenter open onClose={vi.fn()} />);
    act(() => {
      fireEvent.click(screen.getByRole("radio", { name: "Snoozed" }));
    });
    expect(screen.getByRole("radio", { name: "Snoozed" }).getAttribute("aria-checked")).toBe(
      "true"
    );

    act(() => {
      setEntries([makeEntry({ message: "Plain" })]);
    });

    expect(screen.queryByRole("radio", { name: "Snoozed" })).toBeNull();
    expect(screen.getByRole("radio", { name: "All" }).getAttribute("aria-checked")).toBe("true");
  });

  it("leaves the Snoozed tab for All when pruning removes the snoozed thread's last row", () => {
    const until = Date.now() + 10 * 60_000;
    setEntries([
      makeEntry({ message: "Plain" }),
      makeEntry({ message: "Held back", correlationId: "thread", seenAsToast: false }),
    ]);
    useNotificationHistoryStore.setState({ snoozedThreads: { thread: until } });

    render(<NotificationCenter open onClose={vi.fn()} />);
    act(() => {
      fireEvent.click(screen.getByRole("radio", { name: "Snoozed" }));
    });
    expect(screen.getByRole("radio", { name: "Snoozed" }).getAttribute("aria-checked")).toBe(
      "true"
    );

    act(() => {
      useNotificationHistoryStore
        .getState()
        .importEntries(
          Array.from({ length: 200 }, (_, i) =>
            makeEntry({ message: `Newer ${i}`, timestamp: Date.now() + 1000 + i })
          )
        );
    });

    expect(screen.queryByRole("radio", { name: "Snoozed" })).toBeNull();
    expect(screen.getByRole("radio", { name: "All" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps a thread off the rail when it wakes from a snooze after aging out", () => {
    vi.useFakeTimers();
    try {
      const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
      setEntries([
        makeEntry({ type: "warning", message: "Token expiring", seenAsToast: false }),
        makeEntry({
          type: "error",
          message: "Snoozed failure",
          correlationId: "snoozed-thread",
          timestamp: dayAgo + 90_000,
          seenAsToast: false,
        }),
      ]);
      useNotificationHistoryStore.setState({
        snoozedThreads: { "snoozed-thread": Date.now() + 10 * 60_000 },
      });

      render(<NotificationCenter open onClose={vi.fn()} />);
      const pinned = () => screen.getByTestId("needs-attention-section");
      expect(within(pinned()).queryByText("Snoozed failure")).toBeNull();

      // It ages out while snoozed; waking it is not new history, so only the
      // clock having moved at its horizon keeps it off the rail.
      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      act(() => {
        useNotificationHistoryStore.setState({ snoozedThreads: {} });
      });
      expect(within(pinned()).queryByText("Snoozed failure")).toBeNull();
      expect(
        within(screen.getByTestId("chrono-section")).getByText("Snoozed failure")
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("judges an entry marked unread against the time it was marked, not when the inbox opened", () => {
    vi.useFakeTimers();
    try {
      const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
      const failure = makeEntry({
        type: "error",
        message: "Yesterday's failure",
        timestamp: dayAgo + 30_000,
        seenAsToast: true,
      });
      setEntries([failure]);

      render(<NotificationCenter open onClose={vi.fn()} />);
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      act(() => {
        setEntries([{ ...failure, seenAsToast: false }]);
      });

      expect(screen.queryByTestId("needs-attention-section")).toBeNull();
      expect(
        within(screen.getByTestId("chrono-section")).getByText("Yesterday's failure")
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the overflow note when severe unread threads fit within the cap", () => {
    setEntries([makeEntry({ type: "error", message: "Build failed", seenAsToast: false })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.getByTestId("needs-attention-section")).toBeTruthy();
    expect(screen.queryByTestId("needs-attention-overflow")).toBeNull();
  });

  it("stays consistent across All and Unread filter views for mixed read/unread threads", async () => {
    const correlationId = "thread-mixed";
    const t = Date.now();
    setEntries([
      // Newest first per store convention.
      makeEntry({
        id: "info-followup",
        type: "info",
        message: "Followup info",
        correlationId,
        timestamp: t + 1000,
        seenAsToast: false,
      }),
      makeEntry({
        id: "old-error",
        type: "error",
        message: "Old failure",
        correlationId,
        timestamp: t,
        seenAsToast: true,
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.queryByTestId("needs-attention-section")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("Unread"));
    });

    // Pinned section uses raw entries — same group qualifies in both views.
    expect(screen.queryByTestId("needs-attention-section")).toBeTruthy();
  });

  it("sorts pinned entries by severity (error before warning) then by recency", () => {
    const t = Date.now();
    setEntries([
      makeEntry({
        id: "newer-warn",
        type: "warning",
        message: "Newer warning",
        timestamp: t + 10,
        seenAsToast: false,
      }),
      makeEntry({
        id: "newer-err",
        type: "error",
        message: "Newer error",
        timestamp: t + 5,
        seenAsToast: false,
      }),
      makeEntry({
        id: "older-warn",
        type: "warning",
        message: "Old warning",
        timestamp: t,
        seenAsToast: false,
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const pinned = screen.getByTestId("needs-attention-section");
    const messages = within(pinned).getAllByText(/^(Newer|Old) (error|warning)$/);
    // Error first (severity 3), then newer warning, then older warning (sev 2 by recency).
    expect(messages.map((n) => n.textContent)).toEqual([
      "Newer error",
      "Newer warning",
      "Old warning",
    ]);
  });
});

describe("NotificationCenter — Group by context toggle", () => {
  it("offers no grouping choice when there are no entries", async () => {
    render(<NotificationCenter open onClose={vi.fn()} />);
    await openHeaderMenu("More notification actions");
    expect(
      screen.queryByRole("menuitemcheckbox", { name: /Group by project or worktree/ })
    ).toBeNull();
  });

  it("offers grouping as a checked menu item when entries exist", async () => {
    setEntries([makeEntry()]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    await openHeaderMenu("More notification actions");
    const item = screen.getByRole("menuitemcheckbox", { name: /Group by project or worktree/ });
    expect(item.getAttribute("aria-checked")).toBe("false");
  });

  it("selecting the item flips groupByContext", async () => {
    setEntries([makeEntry()]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    await openHeaderMenu("More notification actions");

    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitemcheckbox", { name: /Group by project or worktree/ })
      );
    });

    expect(useNotificationSettingsStore.getState().groupByContext).toBe(true);
  });

  it("reflects an existing grouping as checked, and clears it when selected again", async () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([makeEntry()]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    await openHeaderMenu("More notification actions");
    const item = screen.getByRole("menuitemcheckbox", { name: /Group by project or worktree/ });
    expect(item.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      fireEvent.click(item);
    });

    expect(useNotificationSettingsStore.getState().groupByContext).toBe(false);
  });

  it("renders context section headers with worktree names when groupByContext is on", () => {
    worktreeStoreMock.worktrees.set("wt-1", { worktreeId: "wt-1", name: "feature/login" });
    worktreeStoreMock.worktrees.set("wt-2", { worktreeId: "wt-2", name: "feature/billing" });
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([
      makeEntry({ message: "Login msg", context: { worktreeId: "wt-1" } }),
      makeEntry({ id: "entry-99", message: "Billing msg", context: { worktreeId: "wt-2" } }),
      makeEntry({
        id: "entry-100",
        message: "Stray msg",
        context: { projectId: "proj-x" },
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const headers = screen.getAllByTestId("context-section-header");
    expect(headers.map((h) => h.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("feature/login")])
    );
    expect(headers.map((h) => h.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("feature/billing")])
    );
    // A project this view can't name is called that, never by its id — real
    // project ids are sha256 hashes, and one printed as a heading is noise.
    const labels = headers.map((h) => h.textContent ?? "");
    expect(labels.some((l) => l.includes("proj-x"))).toBe(false);
    expect(labels).toEqual(expect.arrayContaining([expect.stringContaining("Another project")]));
  });

  it("falls back to raw worktreeId when no name is registered", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([makeEntry({ message: "Stray", context: { worktreeId: "wt-unknown" } })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    // No worktree mock entry → the id's last segment still tells sections
    // apart, but it is marked unavailable rather than passed off as live.
    const header = screen.getByTestId("context-section-header");
    expect(header.textContent).toContain("wt-unknown");
    expect(screen.getByTestId("context-section-unavailable")).toBeTruthy();
  });

  it("discloses a clipped section name through the themed tooltip, never a native title", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([makeEntry({ message: "Stray", context: { worktreeId: "wt-unknown" } })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const header = screen.getByTestId("context-section-header");
    expect(header.querySelector("[title]")).toBeNull();
  });

  it("marks a gone main worktree unavailable even when its name is the project's", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    useProjectStore.setState({
      projects: [{ id: "p-atlas", name: "atlas" }],
      currentProject: { id: "p-atlas", name: "atlas" },
    } as never);
    setEntries([
      makeEntry({
        message: "Gone",
        context: { projectId: "p-atlas", worktreeId: "/Users/dev/atlas" },
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const header = screen.getByTestId("context-section-header").textContent ?? "";
    expect(header).toContain("atlas");
    expect(screen.getByTestId("context-section-unavailable")).toBeTruthy();
  });

  it("does not mark another project's worktree unavailable", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    useProjectStore.setState({ currentProject: { id: "p-here" } } as never);
    setEntries([
      makeEntry({ message: "Elsewhere", context: { projectId: "p-there", worktreeId: "wt-x" } }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.queryByTestId("context-section-unavailable")).toBeNull();
  });

  it("does not mark a worktree this view still has as unavailable", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    worktreeStoreMock.worktrees.set("wt-live", { worktreeId: "wt-live", name: "feature-live" });
    setEntries([makeEntry({ message: "Live", context: { worktreeId: "wt-live" } })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.getByTestId("context-section-header").textContent).toContain("feature-live");
    expect(screen.queryByTestId("context-section-unavailable")).toBeNull();
  });

  it("names an app-level entry as the app's own in a group header, never on the row", () => {
    // Printed under every app-level row, the app's name was one repeated line
    // down the list; one group header saying it is not repetition.
    setEntries([makeEntry({ message: "Contextless" })]);
    const { unmount } = render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("notification-source")).toBeNull();
    unmount();

    useNotificationSettingsStore.setState({ groupByContext: true });
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.getByTestId("context-section-header").textContent).toContain(APP_SOURCE_LABEL);
    expect(screen.queryByTestId("notification-source")).toBeNull();
  });

  it("renders distinct context sections for two unknown worktrees (no merge into one 'Other')", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([
      makeEntry({ id: "e1", message: "msg-1", context: { worktreeId: "wt-aaa" } }),
      makeEntry({ id: "e2", message: "msg-2", context: { worktreeId: "wt-bbb" } }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const headers = screen.getAllByTestId("context-section-header");
    expect(headers).toHaveLength(2);
    const labels = headers.map((h) => h.textContent ?? "");
    expect(labels.some((l) => l.includes("wt-aaa"))).toBe(true);
    expect(labels.some((l) => l.includes("wt-bbb"))).toBe(true);
  });

  it("does not render context headers when groupByContext is off", () => {
    setEntries([
      makeEntry({ message: "msg-1", context: { worktreeId: "wt-1" } }),
      makeEntry({ id: "entry-99", message: "msg-2", context: { worktreeId: "wt-2" } }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.queryByTestId("context-section-header")).toBeNull();
  });
});

/** The unprefixed text-colour utility on an element, which is what "reads dimmer" means. */
function textRole(className: string): string | undefined {
  return className.split(/\s+/).find((token) => /^text-text-[a-z]+$/.test(token));
}

describe("NotificationCenter — Filter inactive contrast", () => {
  it("recedes the inactive segment and brightens it on hover, whichever is selected", () => {
    setEntries([makeEntry({ message: "msg-1" })]);
    render(<NotificationCenter open onClose={vi.fn()} />);

    // Filter starts on "All" → "Unread" is the inactive segment. Which colour
    // each segment paints is the design's business; that their FOREGROUNDS
    // differ, and that the inactive one offers a hover lift, is this test's.
    // Comparing whole class strings would not do: these chips also differ by
    // background and weight, so that comparison passes even if both foregrounds
    // collapse to the same role.
    const unread = screen.getByRole("radio", { name: "Unread" });
    expect(textRole(unread.className)).toBeDefined();
    expect(textRole(unread.className)).not.toBe(
      textRole(screen.getByRole("radio", { name: "All" }).className)
    );
    expect(unread.className).toContain("hover:text-text-primary");

    fireEvent.click(unread);

    // After flipping, the roles swap and the invariant has to hold either way.
    const all = screen.getByRole("radio", { name: "All" });
    expect(textRole(all.className)).not.toBe(
      textRole(screen.getByRole("radio", { name: "Unread" }).className)
    );
    expect(all.className).toContain("hover:text-text-primary");
  });

  it("does not render either segment when entries is empty", () => {
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByText("All")).toBeNull();
    expect(screen.queryByText("Unread")).toBeNull();
  });
});

describe("NotificationCenter — New since you last looked divider", () => {
  it("does not render when lastClosedAt is 0 (cold session)", () => {
    setEntries([makeEntry({ message: "Recent msg" })]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("new-since-last-looked")).toBeNull();
  });

  it("does not render when no entry is newer than lastClosedAt", () => {
    const olderTs = Date.now() - 10_000;
    setEntries([makeEntry({ message: "Old msg", timestamp: olderTs })]);
    useUIStore.setState({ lastNotificationCenterClosedAt: Date.now() });
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("new-since-last-looked")).toBeNull();
  });

  it("clears the divider when 'Mark all read' is clicked", async () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    useNotificationHistoryStore.getState().addEntry({
      type: "info",
      message: "Newer",
    });

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.queryByTestId("new-since-last-looked")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("Mark all read"));
    });

    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBe(0);
    expect(screen.queryByTestId("new-since-last-looked")).toBeNull();
  });
});

describe("NotificationCenter — bulk mark-read with Undo", () => {
  function getLastNotifyPayload() {
    const calls = vi.mocked(notifyLib.notify).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1]![0];
  }

  it("'Mark all read' marks every unread entry and emits an undo toast", async () => {
    setEntries([
      makeEntry({ id: "u1", message: "Unread 1", seenAsToast: false }),
      makeEntry({ id: "u2", message: "Unread 2", seenAsToast: false }),
      makeEntry({ id: "r1", message: "Already read", seenAsToast: true }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByText("Mark all read"));
    });

    expect(useNotificationHistoryStore.getState().unreadCount).toBe(0);

    const payload = getLastNotifyPayload();
    expect(payload.message).toBe("Marked 2 as read");
    // `transient` confirmations must not carry `context` (notify drops them in DEV).
    expect(payload.context).toBeUndefined();
    expect(payload.action?.label).toBe("Undo");
  });

  it("undo restores the captured ids back to unread", async () => {
    setEntries([
      makeEntry({ id: "u1", message: "Unread 1", seenAsToast: false }),
      makeEntry({ id: "u2", message: "Unread 2", seenAsToast: false }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByText("Mark all read"));
    });
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(0);

    const payload = getLastNotifyPayload();
    await act(async () => {
      payload.action?.onClick?.();
    });

    expect(useNotificationHistoryStore.getState().unreadCount).toBe(2);
    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.find((e) => e.id === "u1")?.seenAsToast).toBe(false);
    expect(entries.find((e) => e.id === "u2")?.seenAsToast).toBe(false);
  });

  it("undo does not increment evictedToInboxCount (silent restore)", async () => {
    setEntries([makeEntry({ message: "Unread", seenAsToast: false })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByText("Mark all read"));
    });

    const payload = getLastNotifyPayload();
    await act(async () => {
      payload.action?.onClick?.();
    });

    expect(useNotificationHistoryStore.getState().evictedToInboxCount).toBe(0);
  });

  it("does nothing and emits no toast when there are no unread entries", () => {
    setEntries([makeEntry({ message: "Read", seenAsToast: true })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    // The "Mark all read" button only renders when unreadCount > 0.
    expect(screen.queryByText("Mark all read")).toBeNull();
    expect(vi.mocked(notifyLib.notify)).not.toHaveBeenCalled();
  });

  it("'Mark these N read' on the divider marks only entries above the divider", async () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([
      makeEntry({
        id: "new-1",
        message: "Newer 1",
        timestamp: closedAt + 4000,
        seenAsToast: false,
      }),
      makeEntry({
        id: "new-2",
        message: "Newer 2",
        timestamp: closedAt + 3000,
        seenAsToast: false,
      }),
      makeEntry({
        id: "old-1",
        message: "Older",
        timestamp: closedAt - 1000,
        seenAsToast: false,
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(screen.queryByTestId("new-since-last-looked")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText("Mark these 2 read"));
    });

    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.find((e) => e.id === "new-1")?.seenAsToast).toBe(true);
    expect(entries.find((e) => e.id === "new-2")?.seenAsToast).toBe(true);
    expect(entries.find((e) => e.id === "old-1")?.seenAsToast).toBe(false);

    const payload = getLastNotifyPayload();
    expect(payload.message).toBe("Marked 2 as read");
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBe(0);
  });

  it("section 'Mark read' marks only the section's unread entries and does NOT reset lastClosedAt", async () => {
    worktreeStoreMock.worktrees.set("wt-1", { worktreeId: "wt-1", name: "feature/login" });
    worktreeStoreMock.worktrees.set("wt-2", { worktreeId: "wt-2", name: "feature/billing" });
    useNotificationSettingsStore.setState({ groupByContext: true });
    useUIStore.setState({ lastNotificationCenterClosedAt: 99999 });
    setEntries([
      makeEntry({
        id: "wt1-1",
        message: "Login msg 1",
        seenAsToast: false,
        context: { worktreeId: "wt-1" },
      }),
      makeEntry({
        id: "wt1-2",
        message: "Login msg 2",
        seenAsToast: false,
        context: { worktreeId: "wt-1" },
      }),
      makeEntry({
        id: "wt2-1",
        message: "Billing msg",
        seenAsToast: false,
        context: { worktreeId: "wt-2" },
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const headers = screen.getAllByTestId("context-section-header");
    const loginHeader = headers.find((h) => (h.textContent ?? "").includes("feature/login"));
    expect(loginHeader).toBeTruthy();

    // Mark read button is always visible (not gated on hover).
    const markReadBtn = within(loginHeader!).getByRole("button", { name: "Mark read" });
    expect(markReadBtn.className).not.toContain("invisible");

    await act(async () => {
      fireEvent.click(markReadBtn);
    });

    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.find((e) => e.id === "wt1-1")?.seenAsToast).toBe(true);
    expect(entries.find((e) => e.id === "wt1-2")?.seenAsToast).toBe(true);
    expect(entries.find((e) => e.id === "wt2-1")?.seenAsToast).toBe(false);

    // Section "Mark read" must NOT reset the divider — only header + divider do.
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBe(99999);

    const payload = getLastNotifyPayload();
    expect(payload.message).toBe("Marked 2 as read");
  });

  it("section header 'Mark read' button is not rendered when the section has no unread entries", () => {
    worktreeStoreMock.worktrees.set("wt-1", { worktreeId: "wt-1", name: "feature/login" });
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([
      makeEntry({
        id: "wt1-1",
        message: "All read",
        seenAsToast: true,
        context: { worktreeId: "wt-1" },
      }),
    ]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const header = screen.getByTestId("context-section-header");
    expect(within(header).queryByText("Mark read")).toBeNull();
  });
});

describe("NotificationCenter — Jump to new pill", () => {
  type ObserverCallback = (entries: IntersectionObserverEntry[]) => void;
  const observers: { cb: ObserverCallback; targets: Element[]; root: Element | null }[] = [];

  function fireObserver(
    rootBounds: { top: number; bottom: number; left: number; right: number },
    targetTop: number,
    isIntersecting: boolean
  ) {
    for (const o of observers) {
      for (const target of o.targets) {
        o.cb([
          {
            isIntersecting,
            boundingClientRect: {
              top: targetTop,
              bottom: targetTop + 16,
              left: 0,
              right: 100,
              width: 100,
              height: 16,
              x: 0,
              y: targetTop,
              toJSON() {
                return this;
              },
            } as DOMRectReadOnly,
            rootBounds: {
              top: rootBounds.top,
              bottom: rootBounds.bottom,
              left: rootBounds.left,
              right: rootBounds.right,
              width: rootBounds.right - rootBounds.left,
              height: rootBounds.bottom - rootBounds.top,
              x: rootBounds.left,
              y: rootBounds.top,
              toJSON() {
                return this;
              },
            } as DOMRectReadOnly,
            intersectionRatio: isIntersecting ? 1 : 0,
            intersectionRect: {} as DOMRectReadOnly,
            target,
            time: Date.now(),
          } as IntersectionObserverEntry,
        ]);
      }
    }
  }

  beforeEach(() => {
    observers.length = 0;
    useAnnouncerStore.setState({ polite: null, assertive: null, nextId: 1 });
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin: string = "0px";
      readonly scrollMargin: string = "0px";
      readonly thresholds: ReadonlyArray<number> = [0];
      private targets: Element[] = [];
      constructor(callback: ObserverCallback, options?: IntersectionObserverInit) {
        this.root = (options?.root as Element | null) ?? null;
        observers.push({ cb: callback, targets: this.targets, root: this.root as Element | null });
      }
      observe(target: Element) {
        this.targets.push(target);
      }
      unobserve(target: Element) {
        const idx = this.targets.indexOf(target);
        if (idx >= 0) this.targets.splice(idx, 1);
      }
      disconnect() {
        const idx = observers.findIndex((o) => o.targets === this.targets);
        if (idx >= 0) observers.splice(idx, 1);
        this.targets.length = 0;
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  it("does not render when there is no unread divider (cold session)", () => {
    setEntries([makeEntry({ message: "Old msg" })]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("jump-to-new-pill")).toBeNull();
  });

  it("renders pill (hidden) when divider exists and is initially visible", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);
    const pill = screen.getByTestId("jump-to-new-pill");
    expect(pill).toBeTruthy();
    expect(pill.className).toMatch(/opacity-0/);
    expect(pill.className).toMatch(/pointer-events-none/);
  });

  it("becomes visible when divider scrolls below the viewport", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 500, false);
    });

    const pill = screen.getByTestId("jump-to-new-pill");
    expect(pill.className).toMatch(/opacity-100/);
    expect(pill.className).toMatch(/pointer-events-auto/);
  });

  it("stays hidden when divider scrolls above the viewport", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, -50, false);
    });

    const pill = screen.getByTestId("jump-to-new-pill");
    expect(pill.className).toMatch(/opacity-0/);
  });

  it("hides again when divider returns to the viewport", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 500, false);
    });
    expect(screen.getByTestId("jump-to-new-pill").className).toMatch(/opacity-100/);

    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 100, true);
    });
    expect(screen.getByTestId("jump-to-new-pill").className).toMatch(/opacity-0/);
  });

  it("retires the pill on a scroll that jumps straight past the divider", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);
    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 500, false);
    });
    expect(screen.getByTestId("jump-to-new-pill").className).toMatch(/opacity-100/);

    // End / a scrollbar drag: the divider goes from below the viewport to above
    // it without ever intersecting, so the observer reports nothing. The scroll
    // itself has to be enough to retire the pill.
    const scroller = screen.getByRole("list", { name: "Notifications" });
    const divider = screen.getByTestId("new-since-last-looked");
    vi.spyOn(divider, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: -200, width: 360, height: 16 })
    );
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 360, height: 400 })
    );
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(screen.getByTestId("jump-to-new-pill").className).toMatch(/opacity-0/);
  });

  it("announces 'New notifications below' when pill becomes visible", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    expect(useAnnouncerStore.getState().polite).toBeNull();

    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 500, false);
    });

    expect(useAnnouncerStore.getState().polite?.msg).toBe("New notifications below");
  });

  it("clicking the pill scrolls to the divider and lands focus on the first new row in the list", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    // A pinned error sits in the rail above, so the rail's rows come first in
    // flat order — focus has to land on the list's first new row, under the
    // divider, not on the rail.
    setEntries([
      makeEntry({
        id: "pinned-err",
        type: "error",
        message: "Pinned",
        timestamp: closedAt + 4500,
        seenAsToast: false,
      }),
      makeEntry({
        id: "new-info",
        type: "info",
        message: "Newer",
        timestamp: closedAt + 4000,
        seenAsToast: false,
      }),
      makeEntry({ id: "old", message: "Older", timestamp: closedAt - 60_000 }),
    ]);

    const proto = HTMLElement.prototype as unknown as {
      scrollIntoView?: (...args: unknown[]) => void;
    };
    const originalScroll = proto.scrollIntoView;
    const scrollSpy = vi.fn();
    proto.scrollIntoView = scrollSpy;

    try {
      render(<NotificationCenter open onClose={vi.fn()} />);

      act(() => {
        fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 500, false);
      });

      fireEvent.click(screen.getByTestId("jump-to-new-pill"));

      expect(scrollSpy).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
      // A row, not the divider: the list's keys only move between rows.
      const active = document.activeElement;
      expect(active?.getAttribute("role")).toBe("listitem");
      expect(active?.textContent).toContain("Newer");
      expect(screen.getByTestId("chrono-section").contains(active)).toBe(true);
    } finally {
      proto.scrollIntoView = originalScroll;
    }
  });

  it("does not auto-scroll when the panel opens (no scrollIntoView on mount)", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    const proto = HTMLElement.prototype as unknown as {
      scrollIntoView?: (...args: unknown[]) => void;
    };
    const original = proto.scrollIntoView;
    const spy = vi.fn();
    proto.scrollIntoView = spy;
    try {
      render(<NotificationCenter open onClose={vi.fn()} />);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it("hidden pill is aria-hidden and not focusable; visible pill is reachable", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    render(<NotificationCenter open onClose={vi.fn()} />);

    const pill = screen.getByTestId("jump-to-new-pill");
    expect(pill.getAttribute("aria-hidden")).toBe("true");
    expect(pill.getAttribute("tabindex")).toBe("-1");

    act(() => {
      fireObserver({ top: 0, bottom: 400, left: 0, right: 360 }, 500, false);
    });

    expect(pill.getAttribute("aria-hidden")).toBeNull();
    expect(pill.getAttribute("tabindex")).toBe("0");
  });

  it("observer's root is the scroll container (not the popover or document)", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    expect(observers.length).toBeGreaterThan(0);
    const root = observers[observers.length - 1]!.root;
    expect(root).not.toBeNull();
    const scrollDiv = container.querySelector(".overflow-y-auto");
    expect(scrollDiv).not.toBeNull();
    expect(root).toBe(scrollDiv);

    // The pill anchors to the list's viewport, so it must sit outside the
    // scrolling element rather than travel with the content.
    expect(scrollDiv!.contains(screen.getByTestId("jump-to-new-pill"))).toBe(false);
  });

  it("disconnects the observer on unmount", () => {
    const closedAt = Date.now() - 5000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([makeEntry({ message: "Newer", timestamp: closedAt + 4000 })]);

    const { unmount } = render(<NotificationCenter open onClose={vi.fn()} />);
    expect(observers.length).toBeGreaterThan(0);

    unmount();
    expect(observers.length).toBe(0);
  });
});

describe("NotificationCenter — Thread title weight reflects unread state", () => {
  it("renders thread title with font-semibold when any entry is unread", async () => {
    const correlationId = "thread-mixed";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "thread-old",
        type: "info",
        title: "Mixed thread",
        message: "First message",
        correlationId,
        timestamp: Date.now() - 2000,
        seenAsToast: false,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "thread-latest",
        type: "info",
        title: "Mixed thread",
        message: "Latest message",
        correlationId,
        timestamp: Date.now() - 1000,
        seenAsToast: true,
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    const titleEls = await screen.findAllByText("Mixed thread");
    expect(titleEls[0]!.className).toMatch(/font-semibold/);
    expect(titleEls[0]!.className).not.toMatch(/font-medium/);
  });

  it("renders thread title with font-normal when all entries are read", async () => {
    const correlationId = "thread-all-read";
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "read-1",
        type: "info",
        title: "Quiet thread",
        message: "First",
        correlationId,
        timestamp: Date.now() - 2000,
        seenAsToast: true,
      })
    );
    useNotificationHistoryStore.getState().addEntry(
      makeEntry({
        id: "read-2",
        type: "info",
        title: "Quiet thread",
        message: "Second",
        correlationId,
        timestamp: Date.now() - 1000,
        seenAsToast: true,
      })
    );

    render(<NotificationCenter open onClose={vi.fn()} />);

    const titleEls = await screen.findAllByText("Quiet thread");
    expect(titleEls[0]!.className).toMatch(/font-normal/);
  });
});

describe("uiStore — closeNotificationCenter records timestamp", () => {
  it("sets lastNotificationCenterClosedAt to Date.now() when closing", () => {
    useUIStore.setState({ notificationCenterOpen: true, lastNotificationCenterClosedAt: 0 });
    const before = Date.now();
    useUIStore.getState().closeNotificationCenter();
    const after = Date.now();
    expect(useUIStore.getState().notificationCenterOpen).toBe(false);
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBeGreaterThanOrEqual(before);
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBeLessThanOrEqual(after);
  });

  it("does not change the timestamp when already closed", () => {
    useUIStore.setState({
      notificationCenterOpen: false,
      lastNotificationCenterClosedAt: 12345,
    });
    useUIStore.getState().closeNotificationCenter();
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBe(12345);
  });

  it("toggleNotificationCenter records timestamp only on closing transition", () => {
    useUIStore.setState({ notificationCenterOpen: false, lastNotificationCenterClosedAt: 0 });
    useUIStore.getState().toggleNotificationCenter();
    expect(useUIStore.getState().notificationCenterOpen).toBe(true);
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBe(0);

    useUIStore.getState().toggleNotificationCenter();
    expect(useUIStore.getState().notificationCenterOpen).toBe(false);
    expect(useUIStore.getState().lastNotificationCenterClosedAt).toBeGreaterThan(0);
  });
});

describe("NotificationCenter — row actions", () => {
  // Same mapping as the toast the row was born from: severity stays on the
  // row's icon, the actions stay neutral, and forced colours can still tell
  // the recommended one apart.
  it("renders row actions neutral, primary marked apart from secondary", () => {
    getMock.mockReturnValue({ enabled: true });
    setEntries([
      makeEntry({
        id: "a",
        type: "error",
        message: "Push rejected",
        actions: [
          { actionId: "test.pull", label: "Pull and rebase" },
          { actionId: "test.review", label: "Open review", variant: "secondary" },
        ],
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);

    const primary = screen.getByRole("button", { name: "Pull and rebase" });
    const secondary = screen.getByRole("button", { name: "Open review" });
    for (const button of [primary, secondary]) {
      expect(button.className).not.toMatch(/(?:^|\s)(?:[a-z-]+:)*(?:bg|text|border|ring)-status-/);
    }
    expect(primary.getAttribute("data-notification-action")).toBe("primary");
    expect(secondary.getAttribute("data-notification-action")).toBe("secondary");
    expect(primary.className).not.toBe(secondary.className);
  });
});

describe("NotificationCenter — keyboard navigation", () => {
  function getRows(container: HTMLElement): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>('[role="listitem"]'));
  }

  it("bounds the scrollport in flex space, never with a percentage height", () => {
    setEntries([makeEntry(), makeEntry({ id: "entry-2" }), makeEntry({ id: "entry-3" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    const panel = container.querySelector('[data-testid="notification-center"]')!;
    const scrollport = container.querySelector('[role="list"][aria-label="Notifications"]')!;
    expect(panel).toBeTruthy();
    expect(scrollport).toBeTruthy();

    // The rule: every link between the panel and the scrollport carries its
    // bound through flex, and none of them reaches for `h-full`.
    //
    // A percentage height resolves against the SPECIFIED height of its
    // containing block. These wrappers get their heights from flex layout, so
    // their specified height is `auto` and `h-full` silently computes to
    // `auto` — which is exactly what shipped: the scrollport took its full
    // content height (1546px measured, inside a 420px panel), so there was no
    // scrollbar, no wheel scrolling, no keyboard scrolling and no bottom fade,
    // and every row past the fold was painted and then clipped away by the
    // dropdown shell (#12061). jsdom does no layout, so the height itself is
    // unassertable here; the chain that produces it is.
    const chain: Element[] = [];
    for (let el: Element | null = scrollport; el && el !== panel; el = el.parentElement) {
      chain.push(el);
    }
    expect(chain.length).toBeGreaterThan(0);
    for (const el of chain) {
      expect(el.className.toString()).not.toMatch(/\bh-full\b/);
    }
    const chainClasses = chain.map((el) => el.className.toString()).join(" ");
    expect(chainClasses).toMatch(/\bflex-1\b/);
    expect(chainClasses).toMatch(/\bmin-h-0\b/);
  });

  it("takes focus into the panel on open, without landing on a row", () => {
    setEntries([makeEntry(), makeEntry({ id: "entry-2" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const panel = container.querySelector('[data-testid="notification-center"]')!;

    // The panel is portalled to the end of document.body while the bell sits in
    // the toolbar, so leaving focus on the bell means the next Tab walks the
    // rest of the app rather than entering the surface just opened — the rows
    // become reachable in principle only (#12061).
    expect(panel.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(panel);

    // But NOT a row. Focusing the first row on open is a separate decision the
    // code deliberately avoids, and this must not quietly reverse it.
    expect(document.activeElement).not.toBe(getRows(container)[0]);
  });

  it("hands off from the panel root to the list on the first arrow press", () => {
    setEntries([makeEntry(), makeEntry({ id: "entry-2" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const panel = container.querySelector('[data-testid="notification-center"]')!;
    const rows = getRows(container);

    // The list's own handler bails unless activeElement is already a row, so
    // without a bridge on the root the first Down after opening does nothing.
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[0]);

    fireEvent.keyDown(panel, { key: "End" });
    expect(document.activeElement).toBe(rows[rows.length - 1]);
  });

  it("delivers the dialog its trigger advertises, without claiming to be modal", () => {
    setEntries([makeEntry()]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    // The bell carries aria-haspopup="dialog". Something has to be one, and it
    // needs a name. Non-modal on purpose — the rest of the app stays reachable,
    // so aria-modal would be a lie and would hide the app from assistive tech.
    const panel = container.querySelector('[data-testid="notification-center"]')!;
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-label")).toBe("Notifications");
    expect(panel.hasAttribute("aria-modal")).toBe(false);
  });

  it("caps its height against the space available, not a fixed pixel constant", () => {
    setEntries([makeEntry()]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    // A flat `max-h-[420px]` gave the same small box on a 27" display as on a
    // laptop, and overflowed the screen on a short one. The rule is that the
    // cap consults the room the shell reports; the specific ceiling is free to
    // change.
    const panel = container.querySelector('[data-testid="notification-center"]')!;
    expect(panel.className.toString()).toMatch(/--fixed-dropdown-available-height/);
  });

  it("does not mark the container as a list when there are no rows", () => {
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    expect(container.querySelector('[role="list"]')).toBeNull();
  });

  it("renders the first row with tabIndex=0 and the rest with tabIndex=-1", () => {
    setEntries([
      makeEntry({ id: "a", message: "First" }),
      makeEntry({ id: "b", message: "Second" }),
      makeEntry({ id: "c", message: "Third" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const rows = getRows(container);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.getAttribute("tabindex")).toBe("0");
    expect(rows[1]?.getAttribute("tabindex")).toBe("-1");
    expect(rows[2]?.getAttribute("tabindex")).toBe("-1");
  });

  it("moves the roving focus to the next row on j and ArrowDown", () => {
    setEntries([
      makeEntry({ id: "a", message: "First" }),
      makeEntry({ id: "b", message: "Second" }),
      makeEntry({ id: "c", message: "Third" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const rows = getRows(container);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      rows[0]?.focus();
    });
    fireEvent.keyDown(list, { key: "j" });
    expect(getRows(container)[1]?.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(getRows(container)[1]);

    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(getRows(container)[2]?.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(getRows(container)[2]);
  });

  it("moves the roving focus to the previous row on k and ArrowUp", () => {
    setEntries([
      makeEntry({ id: "a", message: "First" }),
      makeEntry({ id: "b", message: "Second" }),
      makeEntry({ id: "c", message: "Third" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;
    const lastRow = getRows(container)[2]!;

    act(() => {
      lastRow.focus();
    });
    fireEvent.keyDown(list, { key: "k" });
    expect(document.activeElement).toBe(getRows(container)[1]);

    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(document.activeElement).toBe(getRows(container)[0]);
  });

  it("clamps at the last row instead of wrapping", () => {
    setEntries([makeEntry({ id: "a" }), makeEntry({ id: "b" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[1]?.focus();
    });
    fireEvent.keyDown(list, { key: "j" });
    expect(document.activeElement).toBe(getRows(container)[1]);
  });

  it("clamps at the first row instead of wrapping", () => {
    setEntries([makeEntry({ id: "a" }), makeEntry({ id: "b" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[0]?.focus();
    });
    fireEvent.keyDown(list, { key: "k" });
    expect(document.activeElement).toBe(getRows(container)[0]);
  });

  it("Home jumps to the first row and End to the last", () => {
    setEntries([
      makeEntry({ id: "a" }),
      makeEntry({ id: "b" }),
      makeEntry({ id: "c" }),
      makeEntry({ id: "d" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[0]?.focus();
    });
    fireEvent.keyDown(list, { key: "End" });
    expect(document.activeElement).toBe(getRows(container)[3]);

    fireEvent.keyDown(list, { key: "Home" });
    expect(document.activeElement).toBe(getRows(container)[0]);
  });

  it("does nothing when focus is outside the row set", () => {
    setEntries([makeEntry({ id: "a" }), makeEntry({ id: "b" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    // No row is focused — j must be a no-op.
    expect(document.activeElement).not.toBe(getRows(container)[0]);
    fireEvent.keyDown(list, { key: "j" });
    expect(getRows(container)[0]?.getAttribute("tabindex")).toBe("0");
    expect(getRows(container)[1]?.getAttribute("tabindex")).toBe("-1");
  });

  it("goes to the focused row's source on Enter, never its primary action", async () => {
    getMock.mockReturnValue({ enabled: true });
    usePanelStore.setState({
      panelsById: { "pane-1": { id: "pane-1", kind: "terminal", location: "grid" } },
      focusedId: null,
    } as never);
    useUIStore.setState({ notificationCenterOpen: true });
    setEntries([
      makeEntry({
        id: "a",
        message: "Has action",
        context: { panelId: "pane-1" },
        actions: [{ actionId: "test.retry", label: "Retry", actionArgs: { x: 1 } }],
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const row = getRows(container)[0]!;

    act(() => {
      row.focus();
    });

    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter" });
    });

    expect(dispatchMock).toHaveBeenCalledWith("panel.focus", { panelId: "pane-1" });
    expect(dispatchMock).not.toHaveBeenCalledWith("test.retry", expect.anything());
    expect(useUIStore.getState().notificationCenterOpen).toBe(false);
  });

  describe("Enter on a row from another workspace", () => {
    const OTHER = "b".repeat(64);
    const switchProject = vi.fn();
    const initialSwitchProject = useProjectStore.getState().switchProject;

    beforeEach(() => {
      switchProject.mockReset().mockResolvedValue(undefined);
      useAnnouncerStore.setState({ polite: null, assertive: null, nextId: 1 });
      useUIStore.setState({ notificationCenterOpen: true });
      useProjectStore.setState({
        currentProject: {
          id: "p1",
          path: "/repos/helios",
          name: "Helios",
          emoji: "🌲",
          lastOpened: 0,
        },
        projects: [{ id: OTHER, path: "/repos/atlas", name: "Atlas", emoji: "🌲", lastOpened: 0 }],
        switchProject,
      });
    });
    afterEach(() => {
      useProjectStore.setState({ switchProject: initialSwitchProject });
    });

    async function pressEnterOn(context: NotificationHistoryEntry["context"]) {
      setEntries([makeEntry({ id: "a", seenAsToast: false, context })]);
      const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
      const row = getRows(container)[0]!;
      act(() => {
        row.focus();
      });
      await act(async () => {
        fireEvent.keyDown(row, { key: "Enter" });
      });
    }

    it("switches there, leaving the row unread and announcing nothing", async () => {
      await pressEnterOn({ projectId: OTHER, worktreeId: "wt-9", panelId: "pane-9" });
      expect(switchProject).toHaveBeenCalledWith(OTHER, {
        focusIntent: { intent: "focus-panel", panelId: "pane-9", worktreeId: "wt-9" },
      });
      expect(useUIStore.getState().notificationCenterOpen).toBe(false);
      expect(useNotificationHistoryStore.getState().entries[0]?.seenAsToast).toBe(false);
      expect(useAnnouncerStore.getState().polite).toBeNull();
    });

    it("says a row from another machine can't be followed", async () => {
      await pressEnterOn({ projectId: OTHER, panelId: "pane-9", hostName: "studio-01" });
      expect(switchProject).not.toHaveBeenCalled();
      expect(useUIStore.getState().notificationCenterOpen).toBe(true);
      expect(useAnnouncerStore.getState().polite?.msg).toBe("It came from another machine");
    });

    it("says a row whose project is gone can't be followed", async () => {
      await pressEnterOn({ projectId: "c".repeat(64), panelId: "pane-9" });
      expect(switchProject).not.toHaveBeenCalled();
      expect(useUIStore.getState().notificationCenterOpen).toBe(true);
      expect(useAnnouncerStore.getState().polite?.msg).toBe("Its project is no longer available");
    });
  });

  it("goes to a live worktree when a worktree-only row is clicked", async () => {
    worktreeStoreMock.worktrees.set("wt-live", { worktreeId: "wt-live", name: "feature-live" });
    setWorktreeIdSetAccessor(() => new Set(["wt-live"]));
    useUIStore.setState({ notificationCenterOpen: true });
    try {
      setEntries([
        makeEntry({ id: "a", message: "Tests failed", context: { worktreeId: "wt-live" } }),
      ]);
      render(<NotificationCenter open onClose={vi.fn()} />);

      await act(async () => {
        fireEvent.click(screen.getByText("Tests failed"));
      });

      expect(dispatchMock).toHaveBeenCalledWith("worktree.select", { worktreeId: "wt-live" });
      expect(useUIStore.getState().notificationCenterOpen).toBe(false);
    } finally {
      setWorktreeIdSetAccessor(() => null);
    }
  });

  it("navigates once from a click on a threaded row, using its latest entry", async () => {
    usePanelStore.setState({
      panelsById: {
        "pane-new": { id: "pane-new", kind: "terminal", location: "grid" },
        "pane-old": { id: "pane-old", kind: "terminal", location: "grid" },
      },
      focusedId: null,
    } as never);
    setEntries([
      makeEntry({
        id: "new",
        correlationId: "t1",
        message: "Latest in thread",
        timestamp: Date.now(),
        context: { panelId: "pane-new" },
      }),
      makeEntry({
        id: "old",
        correlationId: "t1",
        message: "Earlier in thread",
        timestamp: Date.now() - 1000,
        context: { panelId: "pane-old" },
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByText("Latest in thread"));
    });

    const focusCalls = dispatchMock.mock.calls.filter(([id]) => id === "panel.focus");
    expect(focusCalls).toEqual([["panel.focus", { panelId: "pane-new" }]]);
  });

  it("marks an unread row read when a click, Enter or Go to source arrives, never on a dead link", async () => {
    usePanelStore.setState({
      panelsById: { "pane-1": { id: "pane-1", kind: "terminal", location: "grid" } },
      focusedId: null,
    } as never);
    const unread = (id: string, panelId: string) =>
      makeEntry({ id, message: `Row ${id}`, seenAsToast: false, context: { panelId } });
    const isRead = (id: string) =>
      useNotificationHistoryStore.getState().entries.find((e) => e.id === id)?.seenAsToast;

    setEntries([unread("clicked", "pane-1"), unread("dead", "gone")]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByText("Row dead"));
    });
    expect(isRead("dead")).toBe(false);
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(2);

    await act(async () => {
      fireEvent.click(screen.getByText("Row clicked"));
    });
    expect(isRead("clicked")).toBe(true);
    expect(isRead("dead")).toBe(false);
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(1);

    useUIStore.setState({ notificationCenterOpen: true });
    act(() => {
      useNotificationHistoryStore.getState().markUnseenAsToast("clicked", { silent: true });
    });
    const row = getRows(container).find((r) => r.textContent?.includes("Row clicked"))!;
    act(() => {
      row.focus();
    });
    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter" });
    });
    expect(isRead("clicked")).toBe(true);
  });

  it("does nothing on Enter when the row's source is gone", async () => {
    getMock.mockReturnValue({ enabled: true });
    setEntries([
      makeEntry({
        id: "a",
        message: "Stale",
        context: { panelId: "gone" },
        actions: [{ actionId: "test.retry", label: "Retry" }],
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const row = getRows(container)[0]!;

    act(() => {
      row.focus();
    });

    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter" });
    });

    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("dispatches the focused row's primary action on Mod+Enter", async () => {
    getMock.mockReturnValue({ enabled: true });
    setEntries([
      makeEntry({
        id: "a",
        message: "Has action",
        actions: [{ actionId: "test.action", label: "Open", actionArgs: { x: 1 } }],
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const row = getRows(container)[0]!;

    act(() => {
      row.focus();
    });

    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter", metaKey: isMac(), ctrlKey: !isMac() });
    });

    expect(dispatchMock).toHaveBeenCalledWith("test.action", { x: 1 });
  });

  it("closes the inbox once Mod+Enter's action has run (#16937)", async () => {
    getMock.mockReturnValue({ enabled: true });
    useUIStore.setState({ notificationCenterOpen: true });
    setEntries([
      makeEntry({
        id: "a",
        message: "Has action",
        actions: [{ actionId: "test.action", label: "Open", actionArgs: { x: 1 } }],
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const row = getRows(container)[0]!;

    act(() => {
      row.focus();
    });

    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter", metaKey: isMac(), ctrlKey: !isMac() });
    });

    expect(dispatchMock).toHaveBeenCalledWith("test.action", { x: 1 });
    expect(useUIStore.getState().notificationCenterOpen).toBe(false);
  });

  it("does not dispatch on Mod+Enter when the action is unavailable", async () => {
    getMock.mockReturnValue({ enabled: false });
    setEntries([
      makeEntry({
        id: "a",
        message: "Disabled action",
        actions: [{ actionId: "test.action", label: "Open" }],
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const row = getRows(container)[0]!;

    act(() => {
      row.focus();
    });

    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter", metaKey: isMac(), ctrlKey: !isMac() });
    });

    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("does not steal navigation keys while a row dropdown is open", () => {
    setEntries([
      makeEntry({ id: "a", context: { projectId: "p1" } }),
      makeEntry({ id: "b", context: { projectId: "p1" } }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;
    const rows = getRows(container);

    act(() => {
      rows[0]?.focus();
    });

    // Open the kebab menu on the first row — emulates Radix DropdownMenu open.
    const trigger = within(rows[0]!).getByLabelText(/^Options for /);
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });

    // While the dropdown is open, j must NOT navigate.
    fireEvent.keyDown(list, { key: "j" });
    expect(getRows(container)[0]?.getAttribute("tabindex")).toBe("0");
    expect(getRows(container)[1]?.getAttribute("tabindex")).toBe("-1");
  });

  it("restores focus to the surviving row after dismissing the focused row via 'e'", async () => {
    setEntries([
      makeEntry({ id: "a", message: "Stay-1" }),
      makeEntry({ id: "b", message: "Stay-2" }),
      makeEntry({ id: "c", message: "Will go" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[2]?.focus();
    });

    await act(async () => {
      fireEvent.keyDown(list, { key: "e" });
    });

    await waitFor(() => {
      expect(getRows(container)).toHaveLength(2);
    });
    // Focus must have followed to the new last surviving row, not dropped to <body>.
    expect(document.activeElement).toBe(getRows(container)[1]);
  });

  it("resumes navigation after the row dropdown is closed", async () => {
    setEntries([
      makeEntry({ id: "a", context: { projectId: "p1" } }),
      makeEntry({ id: "b", context: { projectId: "p1" } }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;
    const rows = getRows(container);

    act(() => {
      rows[0]?.focus();
    });

    const trigger = within(rows[0]!).getByLabelText(/^Options for /);
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });

    // Close via Escape — Radix should fire onOpenChange(false).
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });

    // After the menu closes, j must navigate again.
    act(() => {
      getRows(container)[0]?.focus();
    });
    fireEvent.keyDown(list, { key: "j" });
    expect(document.activeElement).toBe(getRows(container)[1]);
  });

  it("recovers navigation after a focused-menu row is externally dismissed", async () => {
    setEntries([
      makeEntry({ id: "a", context: { projectId: "p1" } }),
      makeEntry({ id: "b" }),
      makeEntry({ id: "c" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;
    const rows = getRows(container);

    act(() => {
      rows[0]?.focus();
    });

    const trigger = within(rows[0]!).getByLabelText(/^Options for /);
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });

    // External dismissal — bypass the kebab menu entirely. The dropdown
    // counter must reset so navigation isn't permanently stuck.
    await act(async () => {
      useNotificationHistoryStore.getState().dismissEntry("a");
    });

    await waitFor(() => {
      expect(getRows(container)).toHaveLength(2);
    });

    act(() => {
      getRows(container)[0]?.focus();
    });
    fireEvent.keyDown(list, { key: "j" });
    expect(document.activeElement).toBe(getRows(container)[1]);
  });

  it("does not navigate or dismiss when focus is on a descendant button inside the row", async () => {
    getMock.mockReturnValue({ enabled: true });
    setEntries([
      makeEntry({
        id: "a",
        message: "Has action",
        actions: [{ actionId: "test.action", label: "Open", actionArgs: { x: 1 } }],
      }),
      makeEntry({ id: "b", message: "Plain row" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    const actionButton = screen.getByRole("button", { name: "Open" });
    act(() => {
      actionButton.focus();
    });

    fireEvent.keyDown(list, { key: "j" });
    expect(document.activeElement).toBe(actionButton);

    fireEvent.keyDown(list, { key: "e" });
    expect(useNotificationHistoryStore.getState().entries.length).toBe(2);
  });
});

describe("archived tab and 'e' archive keybinding", () => {
  function getRows(container: HTMLElement) {
    return Array.from(container.querySelectorAll('[role="listitem"]')) as HTMLElement[];
  }

  it("'e' archives the focused row without destroying the entry", async () => {
    setEntries([
      makeEntry({ id: "a", message: "Keep" }),
      makeEntry({ id: "b", message: "Archive me" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[1]?.focus();
    });

    await act(async () => {
      fireEvent.keyDown(list, { key: "e" });
    });

    // The All view filters archived entries out, so the row disappears.
    await waitFor(() => {
      expect(getRows(container)).toHaveLength(1);
    });
    // But the underlying entry survives — it moved to the Archived tab.
    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries).toHaveLength(2);
    const archived = entries.find((e) => e.id === "b")!;
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.seenAsToast).toBe(true);
  });

  it("a held 'e' archives only the originally focused row", async () => {
    setEntries([
      makeEntry({ id: "a", message: "First" }),
      makeEntry({ id: "b", message: "Second" }),
      makeEntry({ id: "c", message: "Third" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[0]?.focus();
    });

    await act(async () => {
      fireEvent.keyDown(list, { key: "e" });
    });
    await act(async () => {
      fireEvent.keyDown(list, { key: "e", repeat: true });
      fireEvent.keyDown(list, { key: "e", repeat: true });
    });

    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.filter((e) => e.archivedAt !== null)).toHaveLength(1);
  });

  it("'e' on a thread archives every non-archived entry in the thread", async () => {
    setEntries([
      makeEntry({ id: "t1", message: "first", correlationId: "thread" }),
      makeEntry({ id: "t2", message: "second", correlationId: "thread" }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[0]?.focus();
    });

    await act(async () => {
      fireEvent.keyDown(list, { key: "e" });
    });

    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.find((e) => e.id === "t1")!.archivedAt).not.toBeNull();
    expect(entries.find((e) => e.id === "t2")!.archivedAt).not.toBeNull();
  });

  it("All view hides archived entries", () => {
    setEntries([
      makeEntry({ id: "live", message: "Live entry" }),
      makeEntry({ id: "done", message: "Archived entry", archivedAt: Date.now() }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByText("Live entry")).not.toBeNull();
    expect(screen.queryByText("Archived entry")).toBeNull();
  });

  it("Archived tab shows only archived entries", () => {
    setEntries([
      makeEntry({ id: "live", message: "Live entry" }),
      makeEntry({ id: "done", message: "Archived entry", archivedAt: Date.now() }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    expect(screen.queryByText("Archived entry")).not.toBeNull();
    expect(screen.queryByText("Live entry")).toBeNull();
  });

  it("Unread tab hides archived entries", () => {
    setEntries([
      makeEntry({ id: "unread", message: "Unread live", seenAsToast: false }),
      makeEntry({
        id: "archived-unread",
        message: "Archived ignored",
        seenAsToast: false,
        archivedAt: Date.now(),
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Unread" }));
    expect(screen.queryByText("Unread live")).not.toBeNull();
    expect(screen.queryByText("Archived ignored")).toBeNull();
  });

  it("Archived tab does not render the Needs attention pinned section", () => {
    setEntries([
      makeEntry({
        id: "err",
        type: "error",
        message: "Pinned error",
        seenAsToast: false,
      }),
      makeEntry({
        id: "done",
        message: "Archived entry",
        archivedAt: Date.now(),
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    expect(container.querySelector('[data-testid="needs-attention-section"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    expect(container.querySelector('[data-testid="needs-attention-section"]')).toBeNull();
  });

  it("Archived tab shows the empty state when no archived entries exist", () => {
    setEntries([makeEntry({ id: "live", message: "Live" })]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    expect(screen.queryByText("No archived notifications")).not.toBeNull();
  });

  it("'e' in the Archived tab leaves the entry alone", async () => {
    setEntries([
      makeEntry({ id: "live", message: "Live entry" }),
      makeEntry({ id: "done", message: "Archived entry", archivedAt: Date.now() }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[0]?.focus();
    });

    await act(async () => {
      fireEvent.keyDown(list, { key: "e" });
    });

    // `e` means archive everywhere; one tab over it must not become a delete.
    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.find((e) => e.id === "done")).not.toBeUndefined();
    expect(entries.find((e) => e.id === "live")).not.toBeUndefined();
  });

  it("a modified 'e' does not archive", async () => {
    setEntries([makeEntry({ id: "keep", message: "Keep me" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    const list = container.querySelector<HTMLElement>('[role="list"]')!;
    act(() => {
      getRows(container)[0]?.focus();
    });
    await act(async () => {
      fireEvent.keyDown(list, { key: "e", metaKey: true });
    });
    expect(useNotificationHistoryStore.getState().entries[0]?.archivedAt).toBeNull();
  });

  it("the Archived button is not rendered when there are zero entries", () => {
    setEntries([]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByRole("radio", { name: "Archived" })).toBeNull();
  });

  it("'e' on an archived thread does not destroy live entries sharing the correlationId", async () => {
    setEntries([
      makeEntry({
        id: "live",
        message: "Active partner",
        correlationId: "panel-1",
        archivedAt: null,
        seenAsToast: false,
      }),
      makeEntry({
        id: "arch-a",
        message: "Done A",
        correlationId: "panel-1",
        archivedAt: Date.now(),
      }),
      makeEntry({
        id: "arch-b",
        message: "Done B",
        correlationId: "panel-1",
        archivedAt: Date.now(),
      }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    const list = container.querySelector('[role="list"]') as HTMLElement;

    act(() => {
      getRows(container)[0]?.focus();
    });

    await act(async () => {
      fireEvent.keyDown(list, { key: "e" });
    });

    // The live entry must survive — pressing 'e' on the archived thread must
    // not call dismissByCorrelationId across the correlationId boundary.
    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.find((e) => e.id === "live")).not.toBeUndefined();
  });

  it("Mark all read excludes archived entries from its undo set", () => {
    setEntries([
      makeEntry({ id: "live-unread", message: "Live unread", seenAsToast: false }),
      makeEntry({
        id: "archived-unread",
        message: "Archived unread",
        seenAsToast: false,
        archivedAt: Date.now(),
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    const archived = useNotificationHistoryStore
      .getState()
      .entries.find((e) => e.id === "archived-unread");
    // Archived entry's seenAsToast must stay false — it's done, not unread.
    expect(archived!.seenAsToast).toBe(false);
    // The toast message should report only the live unread count.
    expect(vi.mocked(notifyLib.notify)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Marked 1 as read" })
    );
  });
});

describe("NotificationCenter — scroll shadows", () => {
  let rafSpy: MockInstance | undefined;
  let cafSpy: MockInstance | undefined;
  const frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    frames.length = 0;
    rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => frames.push(cb));
    cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });

  afterEach(() => {
    rafSpy?.mockRestore();
    cafSpy?.mockRestore();
  });

  function flushFrames() {
    act(() => {
      for (const cb of frames.splice(0)) cb(0);
    });
  }

  // jsdom never lays anything out, so the scroll geometry has to be dictated.
  function setScrollMetrics(
    el: HTMLElement,
    metrics: { scrollTop: number; scrollHeight: number; clientHeight: number }
  ) {
    for (const [key, value] of Object.entries(metrics)) {
      Object.defineProperty(el, key, { value, configurable: true });
    }
  }

  // The two overlays are the scroller's siblings, in [top, bottom] document order.
  function readCues(scroller: Element): boolean[] {
    return Array.from(scroller.parentElement!.querySelectorAll(":scope > [data-visible]")).map(
      (el) => el.getAttribute("data-visible") === "true"
    );
  }

  // Resize `target` the way a browser would: only observers actually watching a
  // still-connected `target` hear about it.
  function resizeContent(target: Element) {
    act(() => {
      for (const observer of resizeObservers) {
        if (!observer.targets.has(target) || !target.isConnected) continue;
        observer.callback([], observer);
      }
    });
  }

  it("cues the content hidden above and below the fold as the list scrolls", () => {
    setEntries([makeEntry({ message: "One" }), makeEntry({ message: "Two" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    const scroller = container.querySelector(".overflow-y-auto") as HTMLElement;
    expect(scroller).not.toBeNull();

    // Parked at the top of an overflowing list: only the content below is hidden.
    setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 500, clientHeight: 200 });
    act(() => {
      fireEvent.scroll(scroller);
    });
    flushFrames();
    expect(readCues(scroller)).toEqual([false, true]);

    // Mid-list: content is hidden in both directions.
    setScrollMetrics(scroller, { scrollTop: 150, scrollHeight: 500, clientHeight: 200 });
    act(() => {
      fireEvent.scroll(scroller);
    });
    flushFrames();
    expect(readCues(scroller)).toEqual([true, true]);

    // Scrolled to the end: only the content above is hidden.
    setScrollMetrics(scroller, { scrollTop: 300, scrollHeight: 500, clientHeight: 200 });
    act(() => {
      fireEvent.scroll(scroller);
    });
    flushFrames();
    expect(readCues(scroller)).toEqual([true, false]);
  });

  it("cues content that grows past the fold without any scrolling", () => {
    setEntries([makeEntry({ message: "One" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    const scroller = container.querySelector(".overflow-y-auto") as HTMLElement;
    const listBody = scroller.firstElementChild!;
    expect(readCues(scroller)).toEqual([false, false]);

    // Nobody scrolled — only the ResizeObserver watching the list body can
    // notice that the content now overflows.
    setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 500, clientHeight: 200 });
    resizeContent(listBody);
    flushFrames();

    expect(readCues(scroller)).toEqual([false, true]);
  });

  it("cues content pushed past the fold when the list viewport shrinks", () => {
    setEntries([makeEntry({ message: "One" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    const scroller = container.querySelector(".overflow-y-auto") as HTMLElement;
    expect(readCues(scroller)).toEqual([false, false]);

    // The content never changed — the popover got shorter, so only a resize of
    // the scrollport itself reveals that the same list now overflows.
    setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 300, clientHeight: 100 });
    resizeContent(scroller);
    flushFrames();

    expect(readCues(scroller)).toEqual([false, true]);
  });

  it("clears the cues when the content shrinks back to fit", () => {
    setEntries([makeEntry({ message: "One" }), makeEntry({ message: "Two" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    const scroller = container.querySelector(".overflow-y-auto") as HTMLElement;
    const listBody = scroller.firstElementChild!;

    setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 500, clientHeight: 200 });
    act(() => {
      fireEvent.scroll(scroller);
    });
    flushFrames();
    expect(readCues(scroller)).toEqual([false, true]);

    setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 120, clientHeight: 200 });
    resizeContent(listBody);
    flushFrames();

    expect(readCues(scroller)).toEqual([false, false]);
  });

  it("keeps observing the list body across content swaps", () => {
    setEntries([makeEntry({ message: "One" })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    const scroller = container.querySelector(".overflow-y-auto") as HTMLElement;
    const listBody = scroller.firstElementChild!;

    // Switching to a filter with no rows swaps the list body's contents.
    fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    expect(screen.getByText("No archived notifications")).toBeTruthy();

    // The hook observes firstElementChild once, at mount. If that node were the
    // swapped-out section rather than a stable wrapper, its observer would now
    // be watching a detached element and the cues would never update again.
    expect(scroller.firstElementChild).toBe(listBody);

    setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 500, clientHeight: 200 });
    resizeContent(listBody);
    flushFrames();

    expect(readCues(scroller)).toEqual([false, true]);
  });
});

describe("NotificationCenter — fleet-volume triage", () => {
  const HASH = "3e31f96c37be90df805ad2ea7e10d4f0ae8f1c2b9d6a4e7f0c1b2a3d4e5f6a7b8";

  it("never prints an id as a place: rows and grouped headers name by path segment, not hash or path", () => {
    const wtPath = "/Users/dev/Projects/atlas-api-worktrees/feature-rate-limits";
    setEntries([
      makeEntry({
        id: "a",
        title: "Agent exited",
        message: "Codex exited with code 137.",
        context: { projectId: HASH, worktreeId: wtPath },
      }),
      makeEntry({
        id: "b",
        title: "Idle",
        message: "Terminals idle.",
        context: { projectId: HASH },
      }),
    ]);
    const { unmount } = render(<NotificationCenter open onClose={vi.fn()} />);
    const sources = screen.getAllByTestId("notification-source").map((s) => s.textContent ?? "");
    // An unregistered project is named as such, never printed as its hash and
    // never dropped (a row with no source reads as this project's).
    expect(sources).toEqual(["Another project · feature-rate-limits", "Another project"]);
    unmount();

    useNotificationSettingsStore.setState({ groupByContext: true });
    render(<NotificationCenter open onClose={vi.fn()} />);
    for (const header of screen.getAllByTestId("context-section-header")) {
      const text = header.textContent ?? "";
      expect(text).not.toMatch(/[0-9a-f]{16}/i);
      expect(text).not.toContain("/Users/");
    }
    // Grouped, the header names the place and the rows don't repeat it.
    expect(screen.queryAllByTestId("notification-source")).toHaveLength(0);
  });

  it("marks where new ends: an 'Earlier' boundary sits before the first row older than the watermark", () => {
    const closedAt = Date.now() - 60_000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([
      makeEntry({ id: "n1", message: "New one", timestamp: closedAt + 30_000 }),
      makeEntry({ id: "o1", message: "Old one", timestamp: closedAt - 30_000 }),
      makeEntry({ id: "o2", message: "Older one", timestamp: closedAt - 90_000 }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    const boundaries = screen.getAllByTestId("notification-earlier-boundary");
    expect(boundaries).toHaveLength(1);
    const rows = screen.getAllByRole("listitem");
    const firstOld = rows.find((r) => r.textContent?.includes("Old one"))!;
    const newRow = rows.find((r) => r.textContent?.includes("New one"))!;
    const follows = (a: Node, b: Node) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(newRow, boundaries[0]!)).toBe(true);
    expect(follows(boundaries[0]!, firstOld)).toBe(true);
  });

  it("draws no boundary when everything is new or everything is old", () => {
    const closedAt = Date.now() - 60_000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    setEntries([
      makeEntry({ message: "Old one", timestamp: closedAt - 30_000 }),
      makeEntry({ message: "Older one", timestamp: closedAt - 90_000 }),
    ]);
    const { unmount } = render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("notification-earlier-boundary")).toBeNull();
    unmount();
    setEntries([
      makeEntry({ message: "New one", timestamp: closedAt + 10_000 }),
      makeEntry({ message: "Newer one", timestamp: closedAt + 20_000 }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("notification-earlier-boundary")).toBeNull();
  });

  it("pins an agent asking for input ahead of failures, however much newer the failures are", () => {
    const now = Date.now();
    setEntries([
      makeEntry({
        id: "err",
        type: "error",
        title: "Tests failed",
        message: "12 failed.",
        timestamp: now - 1_000,
        seenAsToast: false,
      }),
      makeEntry({
        id: "ask",
        type: "warning",
        title: "Claude is waiting for input",
        message: "Asked a question.",
        timestamp: now - 600_000,
        seenAsToast: false,
        context: { eventKind: "waiting" },
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    const pinnedRows = within(screen.getByTestId("needs-attention-section")).getAllByRole(
      "listitem"
    );
    expect(pinnedRows[0]!.textContent).toContain("waiting for input");
  });

  it("gives a pinned row its full body, since the rail holds its only copy", () => {
    setEntries([
      makeEntry({
        type: "error",
        title: "Push rejected",
        message: "The remote has commits your branch doesn't.",
        seenAsToast: false,
      }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    const pinned = screen.getByTestId("needs-attention-section");
    expect(within(pinned).getByText("Push rejected")).toBeTruthy();
    // The why stays beside the recovery action it explains.
    expect(within(pinned).getByText(/remote has commits/)).toBeTruthy();
    expect(screen.queryByTestId("chrono-section")).toBeNull();
  });

  it("keeps focus in the list when marking a pinned row read promotes another into its slot", () => {
    const now = Date.now();
    setEntries(
      Array.from({ length: 7 }, (_, i) =>
        makeEntry({
          id: `sev-${i}`,
          type: "error",
          title: `Failure ${i}`,
          message: "Broke.",
          timestamp: now - i * 1_000,
          seenAsToast: false,
        })
      )
    );
    render(<NotificationCenter open onClose={vi.fn()} />);
    const firstPinned = within(screen.getByTestId("needs-attention-section")).getAllByRole(
      "listitem"
    )[0]!;
    act(() => firstPinned.focus());
    act(() => {
      fireEvent.keyDown(firstPinned, { key: "u" });
    });
    // The pinned count stays at five, so nothing about the row COUNT changed —
    // and yet the focused element was replaced.
    const active = document.activeElement;
    expect(active).not.toBe(document.body);
    expect(active?.getAttribute("role")).toBe("listitem");
  });

  it("gives every row's controls a name that says which row they act on", () => {
    setEntries([
      makeEntry({ id: "a", title: "Push rejected", message: "m", context: { projectId: "p" } }),
      makeEntry({ id: "b", title: "Tests failed", message: "m", context: { projectId: "p" } }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    for (const pattern of [/^Dismiss /, /^Options for /]) {
      const names = screen.getAllByLabelText(pattern).map((b) => b.getAttribute("aria-label"));
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("shows the quiet strip for silences the user made, but not for shipped defaults", () => {
    setEntries([makeEntry({ message: "One" })]);
    // Completed ships off, so it being off is not a silence — counting it
    // would put the strip in front of everyone who never touched a setting.
    expect(useNotificationSettingsStore.getInitialState().completedEnabled).toBe(false);
    useNotificationSettingsStore.setState({ completedEnabled: false });
    const defaults = render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.queryByTestId("notification-muted-pill")).toBeNull();
    defaults.unmount();

    useNotificationSettingsStore.setState({ waitingEnabled: false });
    const global = render(<NotificationCenter open onClose={vi.fn()} />);
    const strip = screen.getByTestId("notification-muted-pill");
    expect(strip.textContent).toContain("Waiting");
    // A route to undo it, since no Resume applies to a silence.
    expect(within(strip).getByRole("button").textContent).toBeTruthy();
    global.unmount();

    useNotificationSettingsStore.setState({ waitingEnabled: true });
    const load = vi
      .spyOn(useProjectSettingsStore.getState(), "loadNotificationOverridesForProjects")
      .mockResolvedValue(undefined);
    useProjectStore.setState({
      currentProject: { id: "p1", path: "/repo", name: "Repo", emoji: "🌲", lastOpened: 0 },
    });
    useProjectSettingsStore.setState({
      notificationOverridesByProjectId: { p1: { waitingEnabled: false } },
    });
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.getByTestId("notification-muted-pill").textContent).toContain("This project");
    // Re-read on open: the row menu's silence writes the settings file only.
    expect(load).toHaveBeenCalledWith(["p1"]);
    load.mockRestore();
    useProjectStore.setState({ currentProject: null });
    useProjectSettingsStore.setState({ notificationOverridesByProjectId: {} });
  });

  it("says how much of each grouped place is new", () => {
    const closedAt = Date.now() - 60_000;
    useUIStore.setState({ lastNotificationCenterClosedAt: closedAt });
    useNotificationSettingsStore.setState({ groupByContext: true });
    setEntries([
      makeEntry({ message: "a", timestamp: closedAt + 10_000, context: { worktreeId: "/w/one" } }),
      makeEntry({ message: "b", timestamp: closedAt - 10_000, context: { worktreeId: "/w/one" } }),
      makeEntry({ message: "c", timestamp: closedAt - 20_000, context: { worktreeId: "/w/two" } }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    const headers = screen.getAllByTestId("context-section-header");
    const one = headers.find((h) => h.textContent?.includes("one"))!;
    const two = headers.find((h) => h.textContent?.includes("two"))!;
    expect(within(one).getByTestId("context-section-new").textContent).toContain("1 new");
    expect(within(two).queryByTestId("context-section-new")).toBeNull();
  });

  it("names each grouped section by its place for assistive tech, not a generic label", () => {
    useNotificationSettingsStore.setState({ groupByContext: true });
    worktreeStoreMock.worktrees.set("/w/login", { worktreeId: "/w/login", name: "feature/login" });
    setEntries([makeEntry({ message: "m", context: { worktreeId: "/w/login" } })]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.getByRole("group", { name: /feature\/login/ })).toBeTruthy();
  });

  it("reports silences in other projects the inbox has heard from", () => {
    const load = vi
      .spyOn(useProjectSettingsStore.getState(), "loadNotificationOverridesForProjects")
      .mockResolvedValue(undefined);
    useProjectStore.setState({
      projects: [{ id: "p2", path: "/atlas", name: "Atlas API", emoji: "🌲", lastOpened: 0 }],
    });
    useProjectSettingsStore.setState({
      notificationOverridesByProjectId: { p2: { completedEnabled: false } },
    });
    setEntries([makeEntry({ message: "From Atlas", context: { projectId: "p2" } })]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    expect(screen.getByTestId("notification-muted-pill").textContent).toContain("Atlas API");
    expect(load).toHaveBeenCalledWith(["p2"]);
    load.mockRestore();
    useProjectStore.setState({ projects: [] });
    useProjectSettingsStore.setState({ notificationOverridesByProjectId: {} });
  });

  it("returns to the row after `h` then Escape, so j/k keep working", async () => {
    setEntries([
      makeEntry({ id: "a", title: "First", message: "m", correlationId: "c1" }),
      makeEntry({ id: "b", title: "Second", message: "m", correlationId: "c2" }),
    ]);
    render(<NotificationCenter open onClose={vi.fn()} />);
    const rows = screen.getAllByRole("listitem");
    act(() => rows[0]!.focus());
    act(() => {
      fireEvent.keyDown(rows[0]!, { key: "h" });
    });
    const items = await screen.findAllByRole("menuitem");
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(rows[0]));
  });
});

describe("NotificationCenter — row menu triage", () => {
  async function openRowMenu(container: HTMLElement, index = 0): Promise<void> {
    const row = container.querySelectorAll<HTMLElement>('[role="listitem"]')[index]!;
    const trigger = within(row).getByLabelText(/^Options for /);
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
    });
  }

  it("reads an unread row, and offers to unread it once read", async () => {
    setEntries([makeEntry({ id: "r1", type: "info", seenAsToast: false })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await openRowMenu(container);
    expect(screen.queryByRole("menuitem", { name: /Mark as unread/ })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /Mark as read/ }));
    });
    expect(useNotificationHistoryStore.getState().entries[0]?.seenAsToast).toBe(true);

    await openRowMenu(container);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /Mark as unread/ }));
    });
    expect(useNotificationHistoryStore.getState().entries[0]?.seenAsToast).toBe(false);
  });

  it("archives the whole thread from its row, keeping every entry", async () => {
    setEntries([
      makeEntry({ id: "t1", correlationId: "thread-a", timestamp: 2 }),
      makeEntry({ id: "t2", correlationId: "thread-a", timestamp: 1 }),
    ]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);

    await openRowMenu(container);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /^Archive/ }));
    });

    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.archivedAt !== null)).toBe(true);
  });

  it("offers no Archive on a row that is already archived", async () => {
    // A correlation id so the row still has a menu (Copy correlation ID).
    setEntries([makeEntry({ id: "old", correlationId: "c-old", archivedAt: Date.now() - 1000 })]);
    const { container } = render(<NotificationCenter open onClose={vi.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Archived" }));
    });

    await openRowMenu(container);
    expect(screen.queryByRole("menuitem", { name: /^Archive/ })).toBeNull();
    // Read state doesn't apply to a filed row, so neither command is offered.
    expect(screen.queryByRole("menuitem", { name: /Mark as/ })).toBeNull();
  });
});

describe("NotificationCenter — another host's notifications", () => {
  it("names the host on rows and grouped headers that came from one, and leaves local rows unlabelled", () => {
    setEntries([
      makeEntry({
        id: "remote",
        title: "studio-01: agent waiting",
        message: "Claude is waiting.",
        context: { eventKind: "waiting", hostName: "studio-01" },
      }),
      makeEntry({ id: "local", title: "Idle", message: "Terminals idle." }),
    ]);
    const { unmount } = render(<NotificationCenter open onClose={vi.fn()} />);
    const sources = screen.getAllByTestId("notification-source").map((s) => s.textContent ?? "");
    // Only the row from somewhere else says where; the local app row is here.
    expect(sources).toEqual(["studio-01"]);
    unmount();

    useNotificationSettingsStore.setState({ groupByContext: true });
    render(<NotificationCenter open onClose={vi.fn()} />);
    const headers = screen.getAllByTestId("context-section-header").map((h) => h.textContent ?? "");
    expect(headers).toEqual(
      expect.arrayContaining([
        expect.stringContaining("studio-01"),
        expect.stringContaining("Daintree"),
      ])
    );
    expect(headers.some((h) => h.includes("studio-01") && h.includes("Daintree"))).toBe(false);
  });
});
