// @vitest-environment jsdom
import { render, screen, act, fireEvent } from "@testing-library/react";
import { describe, expect, it, beforeAll, beforeEach, vi, afterEach } from "vitest";
import type { ReactNode } from "react";
import { useNotificationStore } from "@/store/notificationStore";
import { useNotificationHistoryStore } from "@/store/slices/notificationHistorySlice";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { useUIStore } from "@/store/uiStore";
import { notify } from "@/lib/notify";
import { dispatchEscape, _resetForTests as resetEscapeStack } from "@/lib/escapeStack";
import { primeRadix } from "../radix-loader";
import { Toaster } from "../toaster";
import { readIndexCss } from "@/__tests__/support/hostCss";
import { __resetPowerPolicyStateForTests, isScreenLocked } from "@/lib/powerPolicyState";
import type { PowerPolicySnapshot } from "@shared/types/powerPolicy";

// The app root supplies the TooltipProvider. The trigger renders its child
// as-is; the content is dropped so tooltip text can't collide with queries.
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

beforeAll(async () => {
  await primeRadix();
});

const dispatchMock = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));
vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock },
}));

vi.stubGlobal(
  "requestAnimationFrame",
  (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number
);
vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

// jsdom's document.hasFocus() is false unless an element holds focus, which
// would make every toast mount blur-paused (#10056) and never auto-dismiss.
// Pin the focused state file-wide; blur-specific tests override per test.
beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

function addToast(overrides: Record<string, unknown> = {}) {
  return useNotificationStore.getState().addNotification({
    type: "info",
    priority: "low",
    message: "Test message",
    duration: 5000,
    ...overrides,
  });
}

let fixtureElements: HTMLElement[] = [];

// The animated shell that owns motion and pause handlers; the live region
// (role=status/alert) sits inside it and holds only the toast's text.
function toastShell(el: HTMLElement): HTMLElement {
  const shell = el.closest<HTMLElement>("[data-toast]");
  if (!shell) throw new Error("element is not inside a toast");
  return shell;
}

function createFixtureButton(text: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.textContent = text;
  document.body.appendChild(btn);
  fixtureElements.push(btn);
  return btn;
}

describe("Toast accessibility", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    for (const el of fixtureElements) {
      el.remove();
    }
    fixtureElements = [];
  });

  it("announces non-error toast via role=status (polite live region)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ type: "success", message: "Saved" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    expect(toast.textContent).toContain("Saved");
    expect(screen.queryByRole("alert")).toBeNull();
    // The shared announcer must NOT also fire — role=status is the sole
    // live-region path so screen readers only announce once (issue #6331).
    expect(useAnnouncerStore.getState().polite).toBeNull();
    expect(useAnnouncerStore.getState().assertive).toBeNull();
  });

  it("announces error toast via role=alert (assertive live region)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ type: "error", message: "Failed" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("alert");
    expect(toast.textContent).toContain("Failed");
    // No redundant announcer call — role=alert is sufficient (issue #6331).
    expect(useAnnouncerStore.getState().assertive).toBeNull();
    expect(useAnnouncerStore.getState().polite).toBeNull();
  });

  it("renders title and message inside the live region when present", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ title: "Update", message: "Ready" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    expect(toast.textContent).toContain("Update");
    expect(toast.textContent).toContain("Ready");
    expect(useAnnouncerStore.getState().polite).toBeNull();
  });

  it("renders no empty body block for a titled toast with an empty message", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ title: "Couldn't save", message: "" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    expect(toast.textContent).toContain("Couldn't save");
    expect(toast.querySelector(".text-text-secondary.leading-snug")).toBeNull();
  });

  it("uses inboxMessage as the live-region announcement for ReactNode messages", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: (<span>45% complete</span>) as unknown as string,
        inboxMessage: "Downloading update: 45%",
      });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    // sr-only span carries the controlled inboxMessage for assistive tech.
    const srOnlyNode = toast.querySelector(".sr-only");
    expect(srOnlyNode?.textContent).toBe("Downloading update: 45%");
    // The visual ReactNode is aria-hidden so screen readers only hear the
    // controlled inboxMessage — not both (issue #6331).
    const visualNode = screen.getByText("45% complete").closest('[aria-hidden="true"]');
    expect(visualNode).not.toBeNull();
    // Sighted users still see the rendered JSX content.
    expect(screen.getByText("45% complete")).toBeTruthy();
    // The shared announcer must stay silent — the role node is the sole
    // live-region path (issue #6331).
    expect(useAnnouncerStore.getState().polite).toBeNull();
  });

  it("pauses auto-dismiss timer on keyboard focus", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      dismissButton.focus();
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(screen.getByText("Test message")).toBeTruthy();
  });

  it("resumes timer when focus leaves the toast", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    const dismissButton = screen.getByLabelText("Dismiss notification");

    await act(async () => {
      dismissButton.focus();
    });

    await act(async () => {
      dismissButton.blur();
    });

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(screen.queryByText("Test message")).toBeNull();
  });

  it("stays paused when focus moves between toast children", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 1000,
        action: { label: "Undo", onClick: () => {} },
      });
      vi.advanceTimersByTime(16);
    });

    const actionButton = screen.getByText("Undo");
    const dismissButton = screen.getByLabelText("Dismiss notification");

    await act(async () => {
      actionButton.focus();
    });

    await act(async () => {
      fireEvent.blur(actionButton, { relatedTarget: dismissButton });
      fireEvent.focus(dismissButton);
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(screen.getByText("Test message")).toBeTruthy();
  });

  it("does not steal focus on auto-dismiss", async () => {
    const target = createFixtureButton("External");
    target.focus();

    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    expect(document.activeElement).toBe(target);

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(document.activeElement).toBe(target);
  });

  it("applies Tier 2 enter duration and spring easing once visible (issue #6331)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast();
    });
    // rAF (mocked as setTimeout 0) flips isVisible to true; advance after the
    // first commit so the visible-state re-render lands in its own tick.
    await act(async () => {
      vi.advanceTimersByTime(16);
    });

    const toast = toastShell(screen.getByRole("status"));
    expect(toast.style.transitionDuration).toBe("200ms");
    // EASE_SPRING_CRITICAL is a multi-stop linear() spring.
    expect(toast.style.transitionTimingFunction).toContain("linear(");
  });

  it("applies Tier 2 exit duration and accelerate-out easing on dismiss (issue #6331)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast();
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });

    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    const toast = toastShell(screen.getByRole("status"));
    expect(toast.style.transitionDuration).toBe("120ms");
    expect(toast.style.transitionTimingFunction).toBe("cubic-bezier(0.2, 0, 0.7, 0)");
  });

  it("removes the toast from the DOM exactly after UI_EXIT_DURATION (issue #6331)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "Boundary check" });
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });

    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    // Just before the 120ms exit window — toast is still mounted.
    await act(async () => {
      vi.advanceTimersByTime(119);
    });
    expect(screen.queryByText("Boundary check")).toBeTruthy();

    // Cross the exit boundary — toast is unmounted.
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText("Boundary check")).toBeNull();
  });

  it("resets auto-dismiss timer when the message changes", async () => {
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ duration: 3000, message: "Initial" });
      vi.advanceTimersByTime(16);
    });

    // Advance 2s into the 3s timer
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Initial")).toBeTruthy();

    // Update with a NEW message — contentKey bumps, timer resets
    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, {
        message: "Updated",
      });
    });

    // Advance another 2s — original timer would have expired but reset timer hasn't
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Updated")).toBeTruthy();

    // Advance past the full reset duration
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Updated")).toBeNull();
  });

  it("does NOT reset auto-dismiss timer on count-only coalesce (issue #5863)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 3000,
        message: "Same message",
        correlationId: "entity-a",
      });
      vi.advanceTimersByTime(16);
    });

    // Advance 2s into the 3s timer
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Same message")).toBeTruthy();

    // Coalesce with the SAME message — count bumps but contentKey does not,
    // so the auto-dismiss timer must NOT restart.
    await act(async () => {
      addToast({
        duration: 3000,
        message: "Same message",
        correlationId: "entity-a",
      });
    });

    // Advance past the original deadline. If the timer had reset, the toast
    // would still be visible. With the fix it dismisses on schedule.
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Same message")).toBeNull();
  });

  it("persistent (duration:0) toast stays for full new duration when promoted to auto-dismiss", async () => {
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ duration: 0, message: "Copying context…" });
      vi.advanceTimersByTime(16);
    });

    // Simulate a long async operation while the toast is persistent.
    await act(async () => {
      vi.advanceTimersByTime(20000);
    });
    expect(screen.getByText("Copying context…")).toBeTruthy();

    // Operation completes; promote to auto-dismiss with a fresh duration.
    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, {
        message: "Copied 12 files",
        duration: 3000,
      });
    });

    // The toast must remain visible for the new duration, not dismiss
    // immediately because firstShownAt was set 20s ago.
    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.getByText("Copied 12 files")).toBeTruthy();

    // It does dismiss after the new duration elapses.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.queryByText("Copied 12 files")).toBeNull();
  });

  it("hard cap eventually dismisses toasts updated faster than their duration", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 3000,
        message: "msg-0",
        correlationId: "entity-a",
      });
      vi.advanceTimersByTime(16);
    });

    // Hard cap = min(3000 * 3, 15000) = 9000ms after firstShownAt. Drive four
    // message-changing coalesces 2000ms apart; each resets the per-update
    // timer (without the cap, the toast would live forever).
    for (let i = 1; i <= 4; i++) {
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      await act(async () => {
        addToast({
          duration: 3000,
          message: `msg-${i}`,
          correlationId: "entity-a",
        });
      });
    }

    // After the 4th coalesce (~8016ms in), the capped delay collapses to
    // ~984ms instead of resetting to a fresh 3000ms.
    expect(screen.getByText("msg-4")).toBeTruthy();

    // Cross the cap; timer fires, then exit fade removes the toast.
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    expect(screen.queryByText(/msg-/)).toBeNull();
  });

  it("cap does NOT apply when toast has `action` with explicit non-zero duration", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 20000,
        message: "action-toast",
        action: { label: "Retry", onClick: vi.fn() },
      });
      vi.advanceTimersByTime(16);
    });

    // 16s in: a capped toast would have dismissed at 15s.
    await act(async () => {
      vi.advanceTimersByTime(16000);
    });
    expect(screen.getByText("action-toast")).toBeTruthy();

    // Cross the uncapped deadline (20s * 3 = 60s is far out; but the per-update
    // timer fires at 20s from firstShownAt).
    await act(async () => {
      vi.advanceTimersByTime(4500);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("action-toast")).toBeNull();
  });

  it("cap does NOT apply when toast has `actions: [...]` with explicit non-zero duration", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 20000,
        message: "actions-toast",
        actions: [{ label: "Undo", onClick: vi.fn() }],
      });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      vi.advanceTimersByTime(16000);
    });
    expect(screen.getByText("actions-toast")).toBeTruthy();

    // Past the 20s explicit duration + exit fade — dismisses on schedule.
    await act(async () => {
      vi.advanceTimersByTime(4200);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("actions-toast")).toBeNull();
  });

  it("cap does NOT apply to action-bearing toast under coalesce pressure", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 3000,
        message: "action-msg-0",
        correlationId: "entity-b",
        action: { label: "Retry", onClick: vi.fn() },
      });
      vi.advanceTimersByTime(16);
    });

    // Drive four coalesces 2000ms apart. Without the cap exemption the toast
    // would be capped at 15s from firstShownAt (~9000ms of coalesce window).
    for (let i = 1; i <= 4; i++) {
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      await act(async () => {
        addToast({
          duration: 3000,
          message: `action-msg-${i}`,
          correlationId: "entity-b",
          action: { label: "Retry", onClick: vi.fn() },
        });
      });
    }

    // After ~8016ms: a capped toast would collapse delay to ~984ms and dismiss
    // soon after. With the exemption the per-update timer resets each time.
    expect(screen.getByText("action-msg-4")).toBeTruthy();

    // Advance past the full uncapped duration from the last coalesce.
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText(/action-msg-/)).toBeNull();
  });

  it("empty actions array counts as no action, cap still applies", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 20000,
        message: "empty-actions",
        actions: [],
      });
      vi.advanceTimersByTime(16);
    });

    // The cap should still apply since [] has no visible buttons.
    await act(async () => {
      vi.advanceTimersByTime(15100);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("empty-actions")).toBeNull();
  });

  it("fires onDismiss when the user clicks the close button", async () => {
    const onDismiss = vi.fn();
    render(<Toaster />);
    await act(async () => {
      addToast({ onDismiss });
      vi.advanceTimersByTime(16);
    });

    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("does NOT fire onDismiss when the toast was programmatically dismissed (e.g. eviction)", async () => {
    const onDismiss = vi.fn();
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ onDismiss });
      vi.advanceTimersByTime(16);
    });

    // Simulate MAX_VISIBLE_TOASTS eviction: dismissed flag gets set externally,
    // without the user ever clicking the X button.
    await act(async () => {
      useNotificationStore.getState().dismissNotification(toastId!);
    });

    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("does NOT double-fire onDismiss during the eviction fade window if the user then clicks X", async () => {
    const onDismiss = vi.fn();
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ onDismiss });
      vi.advanceTimersByTime(16);
    });

    // Eviction-style dismissal already flipped `dismissed: true`.
    await act(async () => {
      useNotificationStore.getState().dismissNotification(toastId!);
    });

    // User clicks X during the exit fade window before removeNotification.
    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("still dismisses the toast when the onDismiss handler throws synchronously", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Toaster />);
    await act(async () => {
      addToast({
        onDismiss: () => {
          throw new Error("boom");
        },
      });
      vi.advanceTimersByTime(16);
    });

    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    // Toast still enters the fade-out path; after the exit cleanup runs it
    // is removed from the store entirely.
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("Test message")).toBeNull();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it.each([
    ["success", "lucide-circle-check", "text-status-success", "status"],
    ["error", "lucide-circle-x", "text-status-error", "alert"],
    ["info", "lucide-info", "text-status-info", "status"],
    ["warning", "lucide-triangle-alert", "text-status-warning", "status"],
  ] as const)(
    "renders a %s severity icon with the matching status colour",
    async (type, iconClass, colourClass, role) => {
      render(<Toaster />);
      await act(async () => {
        addToast({ type, message: `${type} message` });
        vi.advanceTimersByTime(16);
      });

      const toast = screen.getByRole(role);
      const icon = toast.querySelector(`.${iconClass}`);
      expect(icon).not.toBeNull();
      expect(icon?.parentElement?.className).toContain(colourClass);
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
    }
  );

  it("falls back to the info icon for unknown severity types", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ type: "fatal" as unknown as "info", message: "Unknown severity" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    const icon = toast.querySelector(".lucide-info");
    expect(icon).not.toBeNull();
    expect(icon?.parentElement?.className).toContain("text-status-info");
  });

  it("swaps icon, colour, and role when a toast's severity changes", async () => {
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ type: "info", message: "In progress" });
      vi.advanceTimersByTime(16);
    });

    const initialToast = screen.getByRole("status");
    expect(initialToast.textContent).toContain("In progress");
    expect(initialToast.querySelector(".lucide-info")).not.toBeNull();

    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, {
        type: "error",
        message: "Failed",
      });
    });

    const updatedToast = screen.getByRole("alert");
    expect(updatedToast.querySelector(".lucide-circle-x")).not.toBeNull();
    expect(updatedToast.querySelector(".lucide-info")).toBeNull();
    const iconWrapper = updatedToast.querySelector(".lucide-circle-x")?.parentElement;
    expect(iconWrapper?.className).toContain("text-status-error");
  });

  it("re-announces via the live region when message content updates", async () => {
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ message: "1 agent done" });
      vi.advanceTimersByTime(16);
    });

    const initial = screen.getByRole("status");
    expect(initial.textContent).toContain("1 agent done");

    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, {
        message: "2 agents done",
      });
    });

    // role=status mutates in place; screen readers pick up the live-region
    // change without a separate announcer call (issue #6331).
    const updated = screen.getByRole("status");
    expect(updated.textContent).toContain("2 agents done");
    expect(updated.textContent).not.toContain("1 agent done");
    expect(useAnnouncerStore.getState().polite).toBeNull();
  });
});

describe("Toast count chip overflow & live-region throttling (issue #6427)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("shows the bare ×N glyph for counts at or below 99", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ title: "Build", message: "x", count: 5 });
      vi.advanceTimersByTime(16);
    });

    const chip = screen.getByTestId("toast-coalesce-badge");
    expect(chip.querySelector('[aria-hidden="true"]')?.textContent).toBe("×5");
    expect(screen.getByRole("status").textContent).toContain("5 events");
  });

  it("caps the visible glyph at ×99+ but announces the exact count", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ title: "Build", message: "x", count: 150 });
      vi.advanceTimersByTime(16);
    });

    const chip = screen.getByTestId("toast-coalesce-badge");
    expect(chip.querySelector('[aria-hidden="true"]')?.textContent).toBe("×99+");
    expect(screen.getByRole("status").textContent).toContain("150 events");
  });

  it("clears aria-busy after the trailing 300ms inactivity window", async () => {
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ title: "Build", message: "x", count: 2 });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, { count: 3 });
    });
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBeNull();
  });

  it("extends the aria-busy window when count updates arrive in rapid succession", async () => {
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ title: "Build", message: "x", count: 2 });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, { count: 3 });
    });
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");

    // Almost-but-not-quite past the trailing window — another update lands.
    await act(async () => {
      vi.advanceTimersByTime(200);
      useNotificationStore.getState().updateNotification(toastId!, { count: 4 });
    });
    // Original 300ms timer would have fired at this point if not reset.
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");

    // Past the new trailing window.
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBeNull();
  });

  it("does not set aria-busy when the toast first mounts (no churn yet)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ title: "Build", message: "x", count: 2 });
      vi.advanceTimersByTime(16);
    });

    expect(screen.getByRole("status").getAttribute("aria-busy")).toBeNull();
  });

  it("does not crash if the toast unmounts before the trailing busy timer fires", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Toaster />);
    let toastId: string;
    await act(async () => {
      toastId = addToast({ title: "Build", message: "x", count: 2 });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      useNotificationStore.getState().updateNotification(toastId!, { count: 3 });
    });
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");

    // Dismiss within the 300ms trailing window; the busy timer must not
    // fire setState on the unmounted component.
    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      fireEvent.click(dismissButton);
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    const stateUpdateOnUnmounted = consoleError.mock.calls.find(
      (call) =>
        typeof call[0] === "string" && call[0].includes("Can't perform a React state update")
    );
    expect(stateUpdateOnUnmounted).toBeUndefined();
    consoleError.mockRestore();
  });
});

describe("Toast overflow menu", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
    dispatchMock.mockClear();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("does not render the options trigger when context has no projectId", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ context: { worktreeId: "wt-1" } });
      vi.advanceTimersByTime(16);
    });

    expect(screen.queryByLabelText("Notification options")).toBeNull();
  });

  it.each(["agent", "git", "host", "recovery", "settings", "connectivity"] as const)(
    "renders no options trigger for a projectless routing-only %s toast",
    async (eventKind) => {
      render(<Toaster />);
      await act(async () => {
        addToast({ context: { eventKind }, duration: 0 });
        vi.advanceTimersByTime(16);
      });

      expect(screen.queryByLabelText("Notification options")).toBeNull();
    }
  );

  it.each(["agent", "git", "host", "recovery", "settings", "connectivity"] as const)(
    "offers only Mute, never Silence, on a routing-only %s toast with a project",
    async (eventKind) => {
      render(<Toaster />);
      await act(async () => {
        addToast({ context: { projectId: "p1", eventKind }, duration: 0 });
        vi.advanceTimersByTime(16);
      });

      const trigger = screen.getByLabelText("Notification options");
      await act(async () => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.pointerUp(trigger, { button: 0 });
        fireEvent.click(trigger);
        vi.advanceTimersByTime(16);
      });

      expect(screen.queryByText(/^Silence /)).toBeNull();
      expect(screen.getByText("Mute project notifications")).toBeTruthy();
    }
  );

  it("offers no Silence on the critical toast memory notices still show while silenced", async () => {
    useNotificationSettingsStore.setState({ systemMemoryEnabled: false });
    try {
      render(<Toaster />);
      await act(async () => {
        addToast({ context: { eventKind: "systemMemory" }, duration: 0 });
        vi.advanceTimersByTime(16);
      });

      expect(screen.getByLabelText("Dismiss notification")).toBeTruthy();
      expect(screen.queryByLabelText("Notification options")).toBeNull();
    } finally {
      useNotificationSettingsStore.setState({ systemMemoryEnabled: true });
    }
  });

  it.each(["completed", "waiting", "workingPulse", "uiFeedback", "systemMemory"] as const)(
    "offers Silence on a projectless %s toast and dispatches the kind",
    async (eventKind) => {
      render(<Toaster />);
      await act(async () => {
        addToast({ context: { eventKind }, duration: 0 });
        vi.advanceTimersByTime(16);
      });

      const trigger = screen.getByLabelText("Notification options");
      await act(async () => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.pointerUp(trigger, { button: 0 });
        fireEvent.click(trigger);
        vi.advanceTimersByTime(16);
      });

      await act(async () => {
        fireEvent.click(screen.getByText(/^Silence /));
      });
      expect(dispatchMock).toHaveBeenCalledWith("project.silenceNotificationKind", {
        kind: eventKind,
        projectId: undefined,
      });
    }
  );

  it("leaves out what a standalone root can't reach: the options and the overflow", async () => {
    render(<Toaster standalone />);
    await act(async () => {
      addToast({ context: { projectId: "p1", eventKind: "agent" }, duration: 0 });
      useNotificationHistoryStore.setState({ evictedToInboxCount: 2 });
      vi.advanceTimersByTime(16);
    });

    expect(screen.getByRole("region", { name: "Notifications" })).toBeTruthy();
    expect(screen.queryByLabelText("Notification options")).toBeNull();
    expect(screen.queryByTestId("toast-overflow-pill")).toBeNull();
  });

  it("dispatches project.muteNotifications and dismisses when Mute is selected", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ context: { projectId: "p1" }, duration: 0 });
      vi.advanceTimersByTime(16);
    });

    const trigger = screen.getByLabelText("Notification options");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
      vi.advanceTimersByTime(16);
    });

    const muteItem = screen.getByText("Mute project notifications");
    await act(async () => {
      fireEvent.click(muteItem);
      vi.advanceTimersByTime(16);
    });

    expect(dispatchMock).toHaveBeenCalledWith("project.muteNotifications", {
      projectId: "p1",
    });
  });
});

// Regression coverage for issue #5859 — toasts must dismiss based on severity,
// not the old 3s render-layer fallback. Routes through notify() so the
// severity-based defaults are exercised end-to-end.
describe("Toast severity-based dismissal (issue #5859)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0 });
    useNotificationSettingsStore.setState({
      enabled: true,
      hydrated: true,
      quietHoursEnabled: false,
      quietHoursStartMin: 22 * 60,
      quietHoursEndMin: 8 * 60,
      quietHoursWeekdays: [],
    });
    useAnnouncerStore.setState({ polite: null, assertive: null });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("error toast dismisses around the 8s severity default", async () => {
    render(<Toaster />);
    await act(async () => {
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      notify({ type: "error", message: "Failed once" });
      vi.advanceTimersByTime(16);
    });

    // Just before 8s — still visible.
    await act(async () => {
      vi.advanceTimersByTime(7500);
    });
    expect(screen.getByText("Failed once")).toBeTruthy();

    // Past 8s + the exit fade — gone.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText("Failed once")).toBeNull();
  });

  it("success toast dismisses around the 5s severity default", async () => {
    render(<Toaster />);
    await act(async () => {
      notify({ type: "success", message: "Saved!" });
      vi.advanceTimersByTime(16);
    });

    // Just before 5s — still visible.
    await act(async () => {
      vi.advanceTimersByTime(4500);
    });
    expect(screen.getByText("Saved!")).toBeTruthy();

    // Past 5s + the exit fade — gone.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText("Saved!")).toBeNull();
  });

  it("direct addNotification without duration stays sticky (no instant-dismiss)", async () => {
    // Documents the renderer's guard for callers that bypass notify().
    render(<Toaster />);
    await act(async () => {
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      useNotificationStore.getState().addNotification({
        type: "error",
        priority: "high",
        message: "Stuck",
      });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("Stuck")).toBeTruthy();
  });

  // The toaster's previous DEV-only "non-string message without inboxMessage"
  // mirror has been removed — `NotifyPayload`'s discriminated union makes
  // that shape a compile error at the `notify()` call site, so the renderer
  // no longer needs a runtime backstop.
});

// Issue #6424 — when MAX_VISIBLE_TOASTS evicts a toast into the inbox, surface
// a "+N more" pill below the visible stack so users can discover that
// notifications were silently moved instead of disappearing.
describe("Toast window-blur pause (issue #10056)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("pauses auto-dismiss while the window is blurred and resumes on focus", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Test message")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Test message")).toBeNull();
  });

  it("credits blurred time against the visible-duration cap (no instant dismiss on refocus)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    // Blur far past the wall-clock cap (duration * 3 = 3s). Without the
    // blurred-time credit, refocus would compute a 0ms delay and dismiss the
    // toast the instant the user comes back for it.
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(screen.getByText("Test message")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(screen.getByText("Test message")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.queryByText("Test message")).toBeNull();
  });

  it("starts paused when the toast is created while the window is blurred", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Test message")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Test message")).toBeNull();
  });
});

describe("Toast screen-lock pause (issue #14885)", () => {
  let pushPolicy: ((snapshot: PowerPolicySnapshot) => void) | null = null;

  function setScreenLocked(locked: boolean): void {
    isScreenLocked();
    pushPolicy!({
      level: locked ? "deep" : "active",
      canObserve: !locked,
      onBattery: false,
      screenLocked: locked,
      anyWindowFocused: true,
      anyWindowVisible: true,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
    pushPolicy = null;
    Object.defineProperty(window, "electron", {
      configurable: true,
      writable: true,
      value: {
        events: {
          on: (name: string, cb: (snapshot: PowerPolicySnapshot) => void) => {
            if (name === "system:power-policy-changed") pushPolicy = cb;
            return () => {};
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    Reflect.deleteProperty(window, "electron");
    __resetPowerPolicyStateForTests();
  });

  it("holds a toast on a locked screen that still reports focus, and resumes on unlock", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    // The deadline passes before React re-renders for the lock, so only the
    // eager clear on the lock edge holds the toast.
    act(() => {
      setScreenLocked(true);
      vi.advanceTimersByTime(20_000);
    });
    expect(screen.getByText("Test message")).toBeTruthy();

    await act(async () => setScreenLocked(false));
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(screen.getByText("Test message")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.queryByText("Test message")).toBeNull();
  });

  it("holds the success dwell through the lock", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Settings saved",
        action: { label: "Undo", onClick: () => {}, successLabel: "Undone" },
      });
      vi.advanceTimersByTime(16);
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Undo"));
    });

    act(() => {
      setScreenLocked(true);
      vi.advanceTimersByTime(5000);
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Undone")).toBeTruthy();

    await act(async () => setScreenLocked(false));
    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("Undone")).toBeNull();
  });

  it("starts paused when the toast is raised on a locked screen", async () => {
    setScreenLocked(true);
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Test message")).toBeTruthy();

    await act(async () => setScreenLocked(false));
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Test message")).toBeNull();
  });

  it("stays held until both the lock and a blur have cleared", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    await act(async () => setScreenLocked(true));
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => setScreenLocked(false));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Test message")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Test message")).toBeNull();
  });
});

describe("Toast overflow pill (issue #6424)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useNotificationHistoryStore.setState({
      entries: [],
      unreadCount: 0,
      evictedToInboxCount: 0,
    });
    useUIStore.setState({ notificationCenterOpen: false });
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("does not render the pill when nothing has been evicted", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast();
      vi.advanceTimersByTime(16);
    });
    expect(screen.queryByTestId("toast-overflow-pill")).toBeNull();
  });

  it("renders +1 more after a single eviction", async () => {
    render(<Toaster />);
    await act(async () => {
      useNotificationHistoryStore.setState({ evictedToInboxCount: 1 });
    });
    const pill = screen.getByTestId("toast-overflow-pill");
    expect(pill.textContent).toBe("+1 more");
    expect(pill.getAttribute("aria-live")).toBeNull();
    expect(pill.getAttribute("aria-label")).toBe("1 more in notification center");
  });

  it("opens the notification center and clears the count when clicked", async () => {
    render(<Toaster />);
    await act(async () => {
      useNotificationHistoryStore.setState({ evictedToInboxCount: 2 });
    });

    const pill = screen.getByTestId("toast-overflow-pill");
    await act(async () => {
      fireEvent.click(pill);
    });

    expect(useUIStore.getState().notificationCenterOpen).toBe(true);
    expect(useNotificationHistoryStore.getState().evictedToInboxCount).toBe(0);
    expect(screen.queryByTestId("toast-overflow-pill")).toBeNull();
  });

  it("renders the pill end-to-end when MAX_VISIBLE_TOASTS evicts a real toast", async () => {
    render(<Toaster />);
    // Seed a history entry that's currently 'seenAsToast' (i.e., visible as a
    // toast) and link a toast to it via historyEntryId. When the cap is hit
    // and this toast is evicted, markUnseenAsToast fires and the eviction
    // counter increments — the pill should appear without any direct
    // setState fakery.
    const evictableHistoryId = useNotificationHistoryStore.getState().addEntry({
      type: "info",
      message: "first",
      seenAsToast: true,
    });

    await act(async () => {
      addToast({ message: "first", historyEntryId: evictableHistoryId });
      addToast({ message: "second" });
      addToast({ message: "third" });
      vi.advanceTimersByTime(16);
    });
    expect(screen.queryByTestId("toast-overflow-pill")).toBeNull();

    // The fourth toast pushes the cap and evicts 'first' (oldest non-error).
    await act(async () => {
      addToast({ message: "fourth" });
      vi.advanceTimersByTime(16);
    });

    // History counter incremented through the real eviction path.
    expect(useNotificationHistoryStore.getState().evictedToInboxCount).toBe(1);
    const pill = screen.getByTestId("toast-overflow-pill");
    expect(pill.textContent).toBe("+1 more");
  });

  it("does NOT increment the counter when the notification center is open during eviction", async () => {
    render(<Toaster />);
    // Open the notification center BEFORE evicting — the user is already
    // looking at the inbox, so signaling the arrival twice is contradictory.
    useUIStore.setState({ notificationCenterOpen: true });

    const evictableHistoryId = useNotificationHistoryStore.getState().addEntry({
      type: "info",
      message: "first",
      seenAsToast: true,
    });

    await act(async () => {
      addToast({ message: "first", historyEntryId: evictableHistoryId });
      addToast({ message: "second" });
      addToast({ message: "third" });
      addToast({ message: "fourth" });
      vi.advanceTimersByTime(16);
    });

    // Eviction fired (the entry is now unseen) but the cue counter did not.
    expect(useNotificationHistoryStore.getState().entries[0]!.seenAsToast).toBe(false);
    expect(useNotificationHistoryStore.getState().evictedToInboxCount).toBe(0);
    expect(screen.queryByTestId("toast-overflow-pill")).toBeNull();
  });

  it("renders the pill even when no toasts are currently visible", async () => {
    // Models the steady state after every visible toast has auto-dismissed
    // but the eviction counter is still > 0 — the cue must persist until the
    // user opens the notification center, otherwise the affordance vanishes
    // before they can act on it.
    render(<Toaster />);
    await act(async () => {
      useNotificationHistoryStore.setState({ evictedToInboxCount: 1 });
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("toast-overflow-pill")).toBeTruthy();
  });
});

describe("Toast success dwell — 2000ms (issue #6844)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("success label dwells for ~2000ms before auto-dismissing (synchronous onClick)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Settings saved",
        action: {
          label: "Undo",
          onClick: () => {},
          successLabel: "Undone",
        },
      });
      vi.advanceTimersByTime(16);
    });

    const actionButton = screen.getByText("Undo");
    await act(async () => {
      fireEvent.click(actionButton);
    });

    await act(async () => {
      vi.advanceTimersByTime(1900);
    });
    expect(screen.getByText("Undone")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("Undone")).toBeNull();
  });

  it("success label dwells for ~2000ms before auto-dismissing (async onClick)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Processing…",
        action: {
          label: "Retry",
          onClick: () => Promise.resolve(),
          successLabel: "Retried",
        },
      });
      vi.advanceTimersByTime(16);
    });

    const actionButton = screen.getByText("Retry");
    await act(async () => {
      fireEvent.click(actionButton);
      await Promise.resolve();
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      vi.advanceTimersByTime(1900);
    });
    expect(screen.getByText("Retried")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("Retried")).toBeNull();
  });

  it("an action that opts out of dismissOnClick keeps the toast up and clickable", async () => {
    const onClick = vi.fn();
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 0,
        message: "Update ready",
        action: { label: "Restart to update", onClick, dismissOnClick: false },
      });
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Restart to update"));
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByText("Update ready")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("Restart to update"));
    });
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("action without successLabel dismisses immediately on click (no dwell)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        duration: 0,
        message: "Quick action",
        action: { label: "Dismiss", onClick: () => {} },
      });
      vi.advanceTimersByTime(16);
    });

    const actionButton = screen.getByText("Dismiss");
    await act(async () => {
      fireEvent.click(actionButton);
      vi.advanceTimersByTime(16);
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("Quick action")).toBeNull();
  });
});

describe("Toast a11y, focus, and ergonomics polish (issue #7238)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0, evictedToInboxCount: 0 });
    useAnnouncerStore.setState({ polite: null, assertive: null });
    resetEscapeStack();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    resetEscapeStack();
    for (const el of fixtureElements) {
      el.remove();
    }
    fixtureElements = [];
  });

  it("renders the portal container as a labeled landmark region", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "Hello" });
      vi.advanceTimersByTime(16);
    });
    const region = screen.getByRole("region", { name: /notifications/i });
    expect(region).toBeTruthy();
  });

  it("Escape dismisses the topmost toast first (LIFO)", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "first" });
      vi.advanceTimersByTime(16);
    });
    await act(async () => {
      addToast({ message: "second" });
      vi.advanceTimersByTime(16);
    });
    await act(async () => {
      addToast({ message: "third" });
      vi.advanceTimersByTime(16);
    });

    expect(screen.getByText("third")).toBeTruthy();
    expect(screen.getByText("second")).toBeTruthy();
    expect(screen.getByText("first")).toBeTruthy();

    // First Escape dismisses the newest (third).
    await act(async () => {
      dispatchEscape();
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByText("third")).toBeNull();
    expect(screen.getByText("second")).toBeTruthy();
    expect(screen.getByText("first")).toBeTruthy();

    // Second Escape dismisses second.
    await act(async () => {
      dispatchEscape();
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByText("second")).toBeNull();
    expect(screen.getByText("first")).toBeTruthy();

    // Third Escape dismisses first.
    await act(async () => {
      dispatchEscape();
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByText("first")).toBeNull();
  });

  it("mouseLeave grace does not unpause while focus stays inside the toast", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 1000, message: "stay" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    // Hover, then keyboard-focus the dismiss button while still hovered.
    fireEvent.mouseEnter(toast);
    const closeBtn = screen.getByLabelText("Dismiss notification");
    fireEvent.focus(closeBtn);
    // Pointer leaves; grace timer starts.
    fireEvent.mouseLeave(toast);
    // Past the 500ms grace window, hover-pause clears but focus-pause holds.
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    // Past the toast's 1000ms duration; without focus-pause it would dismiss.
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByText("stay")).toBeTruthy();
  });

  it("mouseLeave grace cancels when the cursor re-enters", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 600, message: "linger" });
      vi.advanceTimersByTime(16);
    });

    const toast = screen.getByRole("status");
    fireEvent.mouseEnter(toast);
    fireEvent.mouseLeave(toast);
    // Re-enter before the 500ms grace fires.
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.mouseEnter(toast);
    // Now wait well past the original grace + dismiss; toast must persist.
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("linger")).toBeTruthy();
  });

  it("restoreFocus skips focus when the previous element has been disconnected", async () => {
    const external = createFixtureButton("external");
    external.focus();
    expect(document.activeElement).toBe(external);

    render(<Toaster />);
    await act(async () => {
      addToast({ message: "with-focus" });
      vi.advanceTimersByTime(16);
    });

    // Focus the toast's dismiss button so restoreFocus has somewhere to send focus from.
    const closeBtn = screen.getByLabelText("Dismiss notification");
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    // Detach the external button before dismissing.
    external.remove();

    // Trigger dismiss; restoreFocus must short-circuit on the disconnected node.
    expect(() => {
      fireEvent.click(closeBtn);
    }).not.toThrow();

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    // Focus should not have landed back on the detached element.
    expect(document.activeElement).not.toBe(external);
  });

  it("count-bump class clears via the 200ms timeout fallback when animationend never fires", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ title: "Updates", message: "ready", count: 1 });
      vi.advanceTimersByTime(16);
    });

    // Advance the count — sets isCountBumping=true.
    await act(async () => {
      const id = useNotificationStore.getState().notifications[0]!.id;
      useNotificationStore.getState().updateNotification(id, { count: 2 });
      vi.advanceTimersByTime(16);
    });
    const chip = screen.getByTestId("toast-coalesce-badge");
    expect(chip.className).toContain("animate-badge-bump");

    // Without firing onAnimationEnd, the 200ms safety fallback must clear it.
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    const chipAfter = screen.getByTestId("toast-coalesce-badge");
    expect(chipAfter.className).not.toContain("animate-badge-bump");
  });
});

describe("Toast action variant rendering (issue #7595)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0, evictedToInboxCount: 0 });
    useAnnouncerStore.setState({ polite: null, assertive: null });
    resetEscapeStack();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    resetEscapeStack();
    for (const el of fixtureElements) {
      el.remove();
    }
    fixtureElements = [];
  });

  // Severity belongs to the icon and the card's edge. An action painted in a
  // status hue competes with it, and status inks are only contrast-gated at
  // 3:1, so the recommended action ends up reading weaker than its neighbour.
  const STATUS_INK = /\b(?:[a-z-]+:)*(?:bg|text|border|ring|outline)-status-/;

  it("never paints an action in a severity colour, whatever the toast's type", async () => {
    render(<Toaster />);
    await act(async () => {
      for (const type of ["info", "success", "warning", "error"] as const) {
        addToast({
          type,
          message: `${type} toast`,
          actions: [
            { label: `${type} primary`, variant: "primary", onClick: vi.fn() },
            { label: `${type} secondary`, variant: "secondary", onClick: vi.fn() },
          ],
        });
      }
      vi.advanceTimersByTime(16);
    });

    for (const type of ["info", "success", "warning", "error"]) {
      for (const variant of ["primary", "secondary"]) {
        const button = screen.getByRole("button", { name: `${type} ${variant}` });
        expect(button.className).not.toMatch(STATUS_INK);
      }
    }
  });

  it("marks each action for the forced-colors hook, defaulting to primary", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        actions: [
          { label: "Default", onClick: vi.fn() },
          { label: "Alt", variant: "secondary", onClick: vi.fn() },
        ],
      });
      vi.advanceTimersByTime(16);
    });

    expect(
      screen.getByRole("button", { name: "Default" }).getAttribute("data-notification-action")
    ).toBe("primary");
    expect(
      screen.getByRole("button", { name: "Alt" }).getAttribute("data-notification-action")
    ).toBe("secondary");
  });

  it("renders mixed primary+secondary actions distinctly in the same toast", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        actions: [
          { label: "Confirm", variant: "primary", onClick: vi.fn() },
          { label: "Cancel", variant: "secondary", onClick: vi.fn() },
        ],
      });
      vi.advanceTimersByTime(16);
    });

    const confirm = screen.getByRole("button", { name: "Confirm" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    // "Distinctly" is the claim: whatever the two variants paint, they must not
    // paint the same thing.
    expect(cancel.className).not.toBe(confirm.className);
  });

  it("dimmed secondary action retains opacity-50, stays focusable, and ignores clicks", async () => {
    let resolvePrimary: () => void = () => {};
    const primaryClick = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolvePrimary = res;
        })
    );
    const cancelClick = vi.fn();

    render(<Toaster />);
    await act(async () => {
      addToast({
        actions: [
          {
            label: "Confirm",
            variant: "primary",
            successLabel: "Confirmed",
            onClick: primaryClick,
          },
          { label: "Cancel", variant: "secondary", onClick: cancelClick },
        ],
      });
      vi.advanceTimersByTime(16);
    });

    const confirm = screen.getByRole("button", { name: "Confirm" });
    fireEvent.click(confirm);

    const cancel = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(cancel.className).toContain("opacity-50");
    expect(cancel.className).toContain("pointer-events-none");
    expect(cancel.getAttribute("data-notification-action")).toBe("secondary");
    // Inert without native `disabled`: Chromium drops focus from a control the
    // moment it becomes disabled, so a keyboard user who just pressed Confirm
    // would land on <body>. The click guard is the real barrier (CSS
    // pointer-events doesn't block fireEvent in JSDOM).
    expect(cancel.disabled).toBe(false);
    expect(confirm.hasAttribute("disabled")).toBe(false);
    expect(cancel.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(cancel);
    expect(cancelClick).not.toHaveBeenCalled();

    // Cleanup the in-flight promise so afterEach timers settle.
    resolvePrimary();
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
  });

  it("legacy singular `action` honors variant: secondary", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        action: { label: "Mute", variant: "secondary", onClick: vi.fn() },
      });
      vi.advanceTimersByTime(16);
    });

    const button = screen.getByRole("button", { name: "Mute" });
    expect(button.getAttribute("data-notification-action")).toBe("secondary");
  });
});

describe("Toast stack motion (issue #9618)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  // The column does not overlap, so shrinking background cards never read as a
  // pile — it only staggered their right edges and cut their text and targets
  // below the floors (12px copy, 24px targets) the front card meets.
  it("keeps every live card at full size and unshifted, whatever its depth", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "First" });
      addToast({ message: "Second" });
      addToast({ message: "Third" });
      vi.advanceTimersByTime(16);
    });

    const toasts = screen.getAllByRole("status").map(toastShell);
    expect(toasts).toHaveLength(3);
    const motion = toasts.map((t) =>
      [
        t.style.transform,
        ...t.className.split(/\s+/).filter((c) => /^(scale|translate|-translate)-/.test(c)),
      ].join(" ")
    );
    for (const m of motion) {
      expect(m).not.toMatch(/scale|translateY|translate-y/);
    }
    expect(new Set(motion).size).toBe(1);
  });

  it("keeps backdrop-blur off the animated wrapper to avoid Chromium 146 flicker", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "Blur split" });
      vi.advanceTimersByTime(16);
    });

    // The animated outer wrapper owns the transform/opacity transition; the
    // backdrop blur lives only on the inner card so the compositor doesn't drop
    // it mid-animation.
    const wrapper = toastShell(screen.getByRole("status"));
    expect(wrapper.className).toContain("transition-[translate,opacity]");
    expect(wrapper.className).not.toContain("backdrop-blur");

    const card = wrapper.firstElementChild as HTMLElement;
    expect(card.className).toContain("backdrop-blur-xl");
    expect(card.className).not.toContain("transition-[translate,opacity]");
  });

  it("scopes the reduced-motion guard to the animated wrapper", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "Reduced motion" });
      vi.advanceTimersByTime(16);
    });

    const wrapper = toastShell(screen.getByRole("status"));
    expect(wrapper.className).toContain("motion-reduce:translate-none");
    const card = wrapper.firstElementChild as HTMLElement;
    expect(card.className).not.toContain("motion-reduce:");
  });
});

describe("Toast drag-region opt-out (issue #12347)", () => {
  beforeEach(() => {
    useNotificationStore.getState().reset();
  });

  it("opts the toast out of the drag region, not its pointer-events-none column", () => {
    // A global banner renders above the toolbar, pushing the drag band below
    // this column's top-14 origin, so toast controls land inside it. Which
    // element carries the opt-out is the whole fix: the column is full-width
    // and always mounted, so stamping it would hold a no-drag rect across the
    // title bar with no toast showing.
    render(<Toaster />);
    act(() => {
      addToast({ message: "Drag region probe" });
    });

    const dismiss = screen.getByRole("button", { name: "Dismiss notification" });
    const stamped = dismiss.closest(".app-no-drag");
    if (!(stamped instanceof HTMLElement)) throw new Error("no opt-out above the dismiss control");
    expect(stamped.className).toContain("pointer-events-auto");
    expect(stamped.className).not.toContain("pointer-events-none");

    const column = document.querySelector('[aria-label="Notifications"]');
    expect(column?.className).toContain("pointer-events-none");
    expect(column?.className.split(/\s+/)).not.toContain("app-no-drag");
  });
});

describe("Toast controls and layering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.getState().reset();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    for (const el of fixtureElements) {
      el.remove();
    }
    fixtureElements = [];
  });

  function zLayers(): Record<string, number> {
    const css = readIndexCss();
    const layers: Record<string, number> = {};
    for (const m of css.matchAll(/--(z-[a-z-]+):\s*(\d+);/g)) layers[m[1]!] = Number(m[2]);
    return layers;
  }

  // A menu portaled out of a toast is only usable if it paints above the toast
  // that owns it; at an equal or lower layer it opens underneath the card.
  it("opens the options menu on a layer above the toast stack", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ context: { projectId: "p1" }, duration: 0 });
      vi.advanceTimersByTime(16);
    });

    const trigger = screen.getByLabelText("Notification options");
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger);
      vi.advanceTimersByTime(16);
    });

    const menu = screen.getByRole("menu");
    const layerTokens = [...menu.className.matchAll(/z-\[var\(--(z-[a-z-]+)\)\]/g)].map(
      (m) => m[1]!
    );
    const layers = zLayers();
    // twMerge keeps the last z utility; that is the one that paints.
    const effective = layers[layerTokens[layerTokens.length - 1]!];
    expect(effective).toBeGreaterThan(layers["z-toast"]!);
  });

  // Hover-only controls are invisible to anyone not already pointing at the
  // card, and the options menu is the only way to silence a noisy kind.
  it("shows the options and dismiss controls at rest, not only on hover", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ context: { projectId: "p1" } });
      vi.advanceTimersByTime(16);
    });

    for (const name of ["Notification options", "Dismiss notification"]) {
      const control = screen.getByLabelText(name);
      expect(control.className).not.toMatch(/(?:^|\s)opacity-0(?:\s|$)/);
    }
  });

  it("holds the toast while an action is still running, past its duration", async () => {
    let resolveAction: () => void = () => {};
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Pending",
        duration: 1000,
        actions: [
          {
            label: "Run",
            successLabel: "Done",
            onClick: () =>
              new Promise<void>((res) => {
                resolveAction = res;
              }),
          },
        ],
      });
      vi.advanceTimersByTime(16);
    });

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Pending")).toBeTruthy();

    resolveAction();
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
  });

  // Focus is handed back to where the user came from when they entered the
  // toast, not to wherever they were when it happened to appear.
  it("returns focus to the element the user entered the toast from", async () => {
    const before = createFixtureButton("Before");
    const after = createFixtureButton("After");
    before.focus();

    render(<Toaster />);
    await act(async () => {
      addToast({ duration: 0 });
      vi.advanceTimersByTime(16);
    });

    after.focus();
    const dismissButton = screen.getByLabelText("Dismiss notification");
    await act(async () => {
      dismissButton.focus();
    });
    await act(async () => {
      fireEvent.click(dismissButton);
    });

    expect(document.activeElement).toBe(after);
  });

  it("keeps every control outside the live region", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        type: "error",
        title: "Push failed",
        message: "Rejected",
        context: { projectId: "p1" },
        actions: [
          { label: "Retry", onClick: vi.fn() },
          { label: "Details", variant: "secondary", onClick: vi.fn() },
        ],
      });
      vi.advanceTimersByTime(16);
    });

    const live = screen.getByRole("alert");
    expect(live.textContent).toContain("Push failed");
    expect(live.querySelectorAll("button, [role='button'], a[href]")).toHaveLength(0);
    expect(toastShell(live).querySelectorAll("button").length).toBeGreaterThanOrEqual(4);
  });

  // cn() is last-wins: a `border` utility after the left width erases it, and
  // the severity edge collapses to the same hairline as the other three sides.
  it("keeps the severity edge wider than the card's hairline border", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ type: "warning" });
      vi.advanceTimersByTime(16);
    });

    const card = toastShell(screen.getByRole("status")).firstElementChild;
    const width = /(?:^|\s)border-l-\[(\d+)px\](?:\s|$)/.exec(card?.className ?? "");
    expect(Number(width?.[1] ?? 0)).toBeGreaterThan(1);
  });

  it("doesn't spend the visible-time cap while the pointer rests on the toast", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "Read me", duration: 1000 });
      vi.advanceTimersByTime(16);
    });

    const shell = toastShell(screen.getByRole("status"));
    fireEvent.mouseEnter(shell);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    fireEvent.mouseLeave(shell);
    // The hover grace, then the timer it re-arms, land in separate commits.
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    const live = useNotificationStore.getState().notifications.find((n) => !n.dismissed);
    expect(live?.message).toBe("Read me");
  });

  it("holds the success confirmation while the pointer rests on the toast", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Branch",
        duration: 0,
        actions: [{ label: "Copy", successLabel: "Copied", onClick: vi.fn() }],
      });
      vi.advanceTimersByTime(16);
    });

    const shell = toastShell(screen.getByRole("status"));
    fireEvent.mouseEnter(shell);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(useNotificationStore.getState().notifications.some((n) => !n.dismissed)).toBe(true);

    fireEvent.mouseLeave(shell);
    // The hover grace, then the dwell it releases, land in separate commits.
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(useNotificationStore.getState().notifications.some((n) => !n.dismissed)).toBe(false);
  });

  it("holds a keyboard-activated confirmation while focus stays inside", async () => {
    const outside = createFixtureButton("Outside");
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Branch",
        duration: 0,
        actions: [{ label: "Copy", successLabel: "Copied", onClick: vi.fn() }],
      });
      vi.advanceTimersByTime(16);
    });

    const copy = screen.getByRole("button", { name: "Copy" });
    await act(async () => {
      copy.focus();
    });
    // Enter/Space activation: a synthetic click with detail 0.
    fireEvent.click(copy, { detail: 0 });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(useNotificationStore.getState().notifications.some((n) => !n.dismissed)).toBe(true);

    await act(async () => {
      outside.focus();
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(useNotificationStore.getState().notifications.some((n) => !n.dismissed)).toBe(false);
  });

  // Chromium focuses a clicked button, so focus alone must not pin a
  // pointer-confirmed toast open.
  it("lets a pointer-activated confirmation dismiss even with focus inside", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Branch",
        duration: 0,
        actions: [{ label: "Copy", successLabel: "Copied", onClick: vi.fn() }],
      });
      vi.advanceTimersByTime(16);
    });

    const copy = screen.getByRole("button", { name: "Copy" });
    await act(async () => {
      copy.focus();
    });
    fireEvent.click(copy, { detail: 1 });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(useNotificationStore.getState().notifications.some((n) => !n.dismissed)).toBe(false);
  });

  it("holds a pointer-confirmed toast once the user moves through it by keyboard", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({
        message: "Branch",
        duration: 0,
        actions: [{ label: "Copy", successLabel: "Copied", onClick: vi.fn() }],
      });
      vi.advanceTimersByTime(16);
    });

    const copy = screen.getByRole("button", { name: "Copy" });
    await act(async () => {
      copy.focus();
    });
    fireEvent.click(copy, { detail: 1 });
    fireEvent.keyDown(copy, { key: "Tab" });
    await act(async () => {
      screen.getByLabelText("Dismiss notification").focus();
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(useNotificationStore.getState().notifications.some((n) => !n.dismissed)).toBe(true);
  });

  // An untitled toast's count belongs beside the event it counts, not on an
  // otherwise empty row above it.
  it("sets an untitled toast's count badge on the message row", async () => {
    render(<Toaster />);
    await act(async () => {
      addToast({ message: "Copied", count: 3 });
      vi.advanceTimersByTime(16);
    });

    const badge = screen.getByTestId("toast-coalesce-badge");
    expect(badge.parentElement?.textContent).toContain("Copied");
  });
});
