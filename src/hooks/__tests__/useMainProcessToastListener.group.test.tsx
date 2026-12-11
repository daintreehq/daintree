// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useMainProcessToastListener } from "../useMainProcessToastListener";
import { _resetCoalesceMap, _resetRateLimitBuckets, _setQuietUntil } from "@/lib/notify";
import { useNotificationStore } from "@/store/notificationStore";
import { useNotificationHistoryStore } from "@/store/slices/notificationHistorySlice";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { useUIStore } from "@/store/uiStore";
import type { MainProcessToastPayload } from "@shared/types/ipc/maps";

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn(() => Promise.resolve({ ok: true })) },
}));

const group = {
  key: "agent-cli-copies",
  title: "Multiple CLI installations found",
  singular: "agent has more than one copy installed",
  plural: "agents have more than one copy installed",
};

function copiesToast(agentId: string, extra: Partial<MainProcessToastPayload> = {}) {
  return {
    type: "warning" as const,
    title: `Multiple ${agentId} installations found`,
    message: `Launches /a/${agentId}. Also found: /b/${agentId}.`,
    agentCliCopies: { agentId },
    group,
    ...extra,
  };
}

let emit: (payload: MainProcessToastPayload) => void = () => {};

describe("grouped main-process toasts (#18441)", () => {
  beforeEach(() => {
    Object.defineProperty(window, "electron", {
      value: {
        notification: {
          onShowToast: (cb: (payload: MainProcessToastPayload) => void) => {
            emit = cb;
            return () => {};
          },
          showNative: vi.fn(),
          setSettings: vi.fn().mockResolvedValue(undefined),
          setSessionMuteUntil: vi.fn(),
        },
      },
      writable: true,
      configurable: true,
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useNotificationStore.setState({ notifications: [] });
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0 });
    useNotificationSettingsStore.setState({
      enabled: true,
      hydrated: true,
      quietHoursEnabled: false,
      quietHoursWeekdays: [],
    });
    useUIStore.setState({ notificationCenterOpen: false });
    _resetCoalesceMap();
    _resetRateLimitBuckets();
    _setQuietUntil(0);
    renderHook(() => useMainProcessToastListener());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const live = () => useNotificationStore.getState().notifications.filter((n) => !n.dismissed);

  it("shows a burst as one counted toast leading to the Notification Center", () => {
    emit(copiesToast("claude"));
    emit(copiesToast("gemini"));
    emit(copiesToast("codex"));

    const toasts = live();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.title).toBe(group.title);
    expect(toasts[0]!.message).toBe("3 agents have more than one copy installed");

    toasts[0]!.action!.onClick();
    expect(useUIStore.getState().notificationCenterOpen).toBe(true);

    // Every toast keeps its own inbox row and its own button there.
    const rows = useNotificationHistoryStore.getState().entries;
    expect(rows.map((r) => r.actions?.[0]?.actionArgs)).toEqual(
      ["codex", "gemini", "claude"].map((subtab) => ({
        tab: "agents",
        subtab,
        sectionId: "agents-cli-copies",
      }))
    );
  });

  it("leaves a lone grouped toast as it was sent", () => {
    emit(copiesToast("claude"));

    const toasts = live();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.title).toBe("Multiple claude installations found");
    expect(toasts[0]!.action?.label).toBe("View copies");
  });

  it("keeps different groups apart", () => {
    emit(copiesToast("claude"));
    emit(copiesToast("gemini", { group: { ...group, key: "other" } }));

    expect(live()).toHaveLength(2);
  });

  it("starts a new toast for a burst after the window", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    emit(copiesToast("claude"));
    vi.setSystemTime(1_000_000 + 5_000);
    emit(copiesToast("gemini"));

    expect(live()).toHaveLength(2);
  });

  it("leaves toasts that don't opt in as separate cards", () => {
    emit(copiesToast("claude", { group: undefined }));
    emit(copiesToast("gemini", { group: undefined }));

    expect(live()).toHaveLength(2);
    expect(live().every((t) => t.action?.label === "View copies")).toBe(true);
  });
});
