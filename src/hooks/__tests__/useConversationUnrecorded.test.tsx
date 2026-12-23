// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const getInfo = vi.hoisted(() => vi.fn());
vi.mock("@/clients", () => ({ terminalClient: { getInfo } }));

let panel: Record<string, unknown> = {};
vi.mock("@/store", () => ({
  usePanelStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ panelsById: { t1: panel, t2: { ...panel, id: "t2" } } }),
}));

const { useConversationUnrecorded, UNRECORDED_CHECK_INTERVAL_MS } =
  await import("../useConversationUnrecorded");

const check = () => act(() => vi.advanceTimersByTimeAsync(UNRECORDED_CHECK_INTERVAL_MS));

beforeEach(() => {
  vi.useFakeTimers();
  getInfo.mockReset();
  getInfo.mockResolvedValue({});
  panel = {
    id: "t1",
    kind: "terminal",
    launchAgentId: "codex",
    detectedAgentId: "codex",
    agentState: "waiting",
  };
});
afterEach(() => vi.useRealTimers());

describe("useConversationUnrecorded (#18552)", () => {
  it("warns only once the host says it holds no id, and stops when it does", async () => {
    const { result } = renderHook(() => useConversationUnrecorded("t1"));
    expect(result.current).toBe(false);
    await check();
    expect(result.current).toBe(true);

    getInfo.mockResolvedValue({ agentSessionId: "thread-1" });
    await check();
    expect(result.current).toBe(false);
    await check();
    expect(getInfo).toHaveBeenCalledTimes(2);
  });

  it("carries no warning over to another pane, and stops asking when it goes", async () => {
    const { result, rerender, unmount } = renderHook(({ id }) => useConversationUnrecorded(id), {
      initialProps: { id: "t1" },
    });
    await check();
    expect(result.current).toBe(true);
    rerender({ id: "t2" });
    expect(result.current).toBe(false);
    unmount();
    getInfo.mockClear();
    await check();
    expect(getInfo).not.toHaveBeenCalled();
  });

  it("takes a failed check as no answer", async () => {
    getInfo.mockRejectedValue(new Error("gone"));
    const { result } = renderHook(() => useConversationUnrecorded("t1"));
    await check();
    expect(result.current).toBe(false);
  });

  it.each([
    ["already holds an id", { agentSessionId: "thread-1" }],
    ["is a plain shell", { launchAgentId: undefined }],
    ["has another agent running", { detectedAgentId: "claude" }],
    ["has exited", { agentState: "exited" }],
  ])("asks nothing for a pane that %s", async (_label, overrides) => {
    panel = { ...panel, ...overrides };
    const { result } = renderHook(() => useConversationUnrecorded("t1"));
    await check();
    expect(getInfo).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });
});
