// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistantSlotKey } from "@shared/config/assistantSlots";
import { useKeptConversationForgottenSync } from "../useKeptConversationForgottenSync";
import { useHelpPanelStore } from "@/store/helpPanelStore";

describe("useKeptConversationForgottenSync (#18358)", () => {
  let emit:
    | ((payload: {
        projectId: string;
        slot: number;
        agentId: string;
        agentSessionId: string;
      }) => void)
    | null = null;
  const off = vi.fn();

  beforeEach(() => {
    emit = null;
    off.mockReset();
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        help: {
          onKeptConversationForgotten: (cb: typeof emit) => {
            emit = cb;
            return off;
          },
        },
      },
    });
    useHelpPanelStore.setState(useHelpPanelStore.getInitialState(), true);
    useHelpPanelStore.setState({
      hibernateSessions: {
        [assistantSlotKey("p1", 2)]: { sessionId: "a", cwd: "/r", agentId: "claude" },
        [assistantSlotKey("p1", 3)]: { sessionId: "b", cwd: "/r", agentId: "claude" },
        [assistantSlotKey("p2", 2)]: { sessionId: "c", cwd: "/o", agentId: "claude" },
      },
    });
  });

  afterEach(cleanup);

  it("drops only the forgotten conversation's mirror, and stops listening on unmount", () => {
    const { unmount } = renderHook(() => useKeptConversationForgottenSync());
    emit!({ projectId: "p1", slot: 2, agentId: "claude", agentSessionId: "a" });

    expect(Object.keys(useHelpPanelStore.getState().hibernateSessions).sort()).toEqual(
      [assistantSlotKey("p1", 3), assistantSlotKey("p2", 2)].sort()
    );
    unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it("keeps a newer conversation the session holds by the time the news arrives", () => {
    renderHook(() => useKeptConversationForgottenSync());
    emit!({ projectId: "p1", slot: 3, agentId: "claude", agentSessionId: "older" });
    emit!({ projectId: "p1", slot: 2, agentId: "codex", agentSessionId: "a" });

    expect(Object.keys(useHelpPanelStore.getState().hibernateSessions)).toHaveLength(3);
  });
});
