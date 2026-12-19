// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useMainProcessToastListener } from "../useMainProcessToastListener";
import { _resetCoalesceMap, _resetRateLimitBuckets, _setQuietUntil } from "@/lib/notify";
import { useNotificationStore } from "@/store/notificationStore";
import { useNotificationHistoryStore } from "@/store/slices/notificationHistorySlice";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { useUIStore } from "@/store/uiStore";
import { useToolbarPreferencesStore } from "@/store/toolbarPreferencesStore";
import type { MainProcessToastPayload } from "@shared/types/ipc/maps";

const dispatchMock = vi.hoisted(() =>
  vi.fn<(id: string, args?: unknown, options?: unknown) => Promise<{ ok: boolean }>>(() =>
    Promise.resolve({ ok: true })
  )
);
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch: dispatchMock } }));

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
    emit(copiesToast("Claude"));
    emit(copiesToast("Gemini"));

    expect(live()).toHaveLength(1);
    expect(live()[0]!.message).toBe("2 agents have more than one copy installed");

    emit(copiesToast("Codex"));
    const toasts = live();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.title).toBe(group.title);
    expect(toasts[0]!.message).toBe("3 agents have more than one copy installed");

    toasts[0]!.action!.onClick();
    expect(useUIStore.getState().notificationCenterOpen).toBe(true);

    // Every toast keeps its own inbox row and its own button there.
    const rows = useNotificationHistoryStore.getState().entries;
    expect(rows.map((r) => [r.actions?.[0]?.actionId, r.actions?.[0]?.actionArgs])).toEqual(
      ["Codex", "Gemini", "Claude"].map((subtab) => [
        "app.settings.openTab",
        { tab: "agents", subtab, sectionId: "agents-cli-copies" },
      ])
    );
  });

  it("leaves a lone grouped toast as it was sent, with its own agent's button", async () => {
    emit(copiesToast("Claude"));

    const toasts = live();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.title).toBe("Multiple Claude installations found");
    await toasts[0]!.action!.onClick();
    expect(dispatchMock).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "agents", subtab: "Claude", sectionId: "agents-cli-copies" },
      { source: "user" }
    );
  });

  it("counts each group apart", () => {
    const other = { ...group, key: "other", title: "Other copies found" };
    emit(copiesToast("Claude"));
    emit(copiesToast("Gemini", { group: other }));
    emit(copiesToast("Codex"));
    emit(copiesToast("Qwen", { group: other }));

    expect(live().map((t) => [t.title, t.message])).toEqual([
      [group.title, "2 agents have more than one copy installed"],
      [other.title, "2 agents have more than one copy installed"],
    ]);
  });

  it("joins a toast inside the window and starts a new one after it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    emit(copiesToast("Claude"));
    vi.setSystemTime(1_000_000 + 1_500);
    emit(copiesToast("Gemini"));
    expect(live()).toHaveLength(1);

    vi.setSystemTime(1_000_000 + 1_500 + 5_000);
    emit(copiesToast("Codex"));
    expect(live().map((t) => t.title)).toEqual([group.title, "Multiple Codex installations found"]);
  });

  it("lets a replacement win over a group", () => {
    emit(copiesToast("Claude", { replaceKey: "k1" }));
    emit(copiesToast("Gemini", { replaceKey: "k2" }));

    expect(live().map((t) => t.title)).toEqual([
      "Multiple Claude installations found",
      "Multiple Gemini installations found",
    ]);
  });

  it("keeps a group's toasts apart while the bell that opens the inbox is unpinned", () => {
    const { layout } = useToolbarPreferencesStore.getState();
    useToolbarPreferencesStore.setState({
      layout: {
        ...layout,
        pinnedButtons: { ...layout.pinnedButtons, "notification-center": false },
      },
    });
    try {
      emit(copiesToast("Claude"));
      emit(copiesToast("Gemini"));
      expect(live().map((t) => t.action?.label)).toEqual(["View copies", "View copies"]);
    } finally {
      useToolbarPreferencesStore.setState({ layout });
    }
  });

  it("leaves toasts that don't opt in as separate cards", () => {
    const { group: _group, ...ungrouped } = copiesToast("Claude");
    emit(ungrouped);
    emit(ungrouped);

    expect(live()).toHaveLength(2);
    expect(live().every((t) => t.action?.label === "View copies")).toBe(true);
  });
});
