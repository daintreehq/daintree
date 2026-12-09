import { afterEach, describe, expect, it, vi } from "vitest";

const { titleHandlers, unsubscribe, updateLastObservedTitle } = vi.hoisted(() => ({
  titleHandlers: [] as Array<(payload: { id: string; title: string }) => void>,
  unsubscribe: vi.fn(),
  updateLastObservedTitle: vi.fn(),
}));

vi.mock("@/clients", () => ({
  terminalClient: {
    onObservedTitle: vi.fn((handler: (payload: { id: string; title: string }) => void) => {
      titleHandlers.push(handler);
      return unsubscribe;
    }),
  },
}));
vi.mock("@/store/panelStore", () => ({
  usePanelStore: {
    getState: () => ({ panelsById: { t1: { id: "t1" } }, updateLastObservedTitle }),
  },
}));

import { setupObservedTitleListeners } from "../observedTitle";
import { observedTitleChangedSince, observedTitleEventMark } from "@/store/observedTitleEvents";

describe("setupObservedTitleListeners (#18369)", () => {
  afterEach(() => {
    titleHandlers.length = 0;
    vi.clearAllMocks();
  });

  it("labels the pane from the host's title and marks a title a pane took as newer than a record", () => {
    const listeners = setupObservedTitleListeners();
    const mark = observedTitleEventMark();

    titleHandlers[0]!({ id: "t1", title: "Fix the login flow" });
    // No pane took this one, so a record read before it still says more.
    titleHandlers[0]!({ id: "t2", title: "Run the tests" });

    expect(updateLastObservedTitle).toHaveBeenCalledWith("t1", "Fix the login flow");
    expect(observedTitleChangedSince("t1", mark)).toBe(true);
    expect(observedTitleChangedSince("t2", mark)).toBe(false);

    listeners.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(observedTitleChangedSince("t1", mark)).toBe(false);
  });
});
