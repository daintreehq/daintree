import { afterEach, describe, expect, it, vi } from "vitest";

import type { CliAvailabilitySnapshot } from "@shared/types";

const syncFromHost = vi.hoisted(() => vi.fn(async () => {}));
const applyHostSnapshot = vi.hoisted(() => vi.fn());
const onCopiesChanged = vi.hoisted(() =>
  vi.fn<(callback: (change: { agentId: string }) => void) => () => void>()
);
const onChanged = vi.hoisted(() =>
  vi.fn<(callback: (snapshot: CliAvailabilitySnapshot) => void) => () => void>()
);

vi.mock("@/clients", () => ({ cliAvailabilityClient: { onCopiesChanged, onChanged } }));
vi.mock("@/store/cliAvailabilityStore", () => ({
  useCliAvailabilityStore: { getState: () => ({ syncFromHost, applyHostSnapshot }) },
}));
const resync = vi.hoisted(() => ({ listener: null as null | (() => void), off: vi.fn() }));
vi.mock("@/store/hostResyncSignal", () => ({
  onHostResync: (listener: () => void) => {
    resync.listener = listener;
    return resync.off;
  },
}));

import { initAgentCliChoiceSync } from "../agentCliChoiceSync";

describe("initAgentCliChoiceSync (#16399)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("rereads this view's launch details whenever any view changes a choice", () => {
    vi.stubGlobal("window", { electron: { agentCliCopies: { onChanged: vi.fn() } } });
    const unsubscribe = vi.fn();
    onCopiesChanged.mockReturnValue(unsubscribe);

    const dispose = initAgentCliChoiceSync();
    onCopiesChanged.mock.calls[0]![0]({ agentId: "claude" });

    expect(syncFromHost).toHaveBeenCalledTimes(1);
    dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(resync.off).toHaveBeenCalledTimes(1);
  });

  // A remote view whose link dropped may have missed the change.
  it("rereads once a remote view's link is back", () => {
    vi.stubGlobal("window", { electron: { agentCliCopies: { onChanged: vi.fn() } } });
    onCopiesChanged.mockReturnValue(vi.fn());

    initAgentCliChoiceSync();
    resync.listener?.();

    expect(syncFromHost).toHaveBeenCalledTimes(1);
  });

  // Another view's check, so a view nobody focuses stops reporting the old one (#18466).
  it("takes every check the host publishes, and stops when disposed", () => {
    vi.stubGlobal("window", { electron: { cliAvailability: { onChanged: vi.fn() } } });
    const unsubscribe = vi.fn();
    onChanged.mockReturnValue(unsubscribe);
    const snapshot: CliAvailabilitySnapshot = {
      availability: { claude: "unauthenticated" },
      details: { claude: { state: "unauthenticated", resolvedPath: "/bin/claude", via: "which" } },
      checkedAt: 5_000,
      revision: 2,
      hostRunId: "host-1",
    };

    const dispose = initAgentCliChoiceSync();
    onChanged.mock.calls[0]![0](snapshot);

    expect(applyHostSnapshot).toHaveBeenCalledWith(snapshot);
    expect(syncFromHost).not.toHaveBeenCalled();
    dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does nothing where the bridge has no such event", () => {
    vi.stubGlobal("window", { electron: {} });

    const dispose = initAgentCliChoiceSync();

    expect(onCopiesChanged).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(() => dispose()).not.toThrow();
  });
});
