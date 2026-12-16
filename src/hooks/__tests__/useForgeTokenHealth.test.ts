// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { ForgeTokenHealthChangedPayload } from "@shared/types/ipc/forge";
import type { ForgeTokenHealthState } from "@shared/types/forge";

const PROVIDER_ID = "daintree.github.github";
const SUPERSEDE_KEY = `forge-token:${PROVIDER_ID}`;
// A forge whose token each host keeps for itself; GitHub's is the Shell's (#18513).
const GITEA_ID = "acme.gitea.gitea";

let healthListener: ((payload: ForgeTokenHealthChangedPayload) => void) | null = null;
const cleanupMock = vi.fn();
const onTokenHealthChangedMock = vi.fn(
  (callback: (payload: ForgeTokenHealthChangedPayload) => void): (() => void) => {
    healthListener = callback;
    return cleanupMock;
  }
);
const getTokenHealthMock = vi.fn((_providerId: string): Promise<ForgeTokenHealthState | null> =>
  Promise.resolve({ status: "unknown", tokenVersion: 0, checkedAt: 0 })
);

vi.mock("@/clients/forgeClient", () => ({
  forgeClient: {
    onTokenHealthChanged: (cb: (payload: ForgeTokenHealthChangedPayload) => void) =>
      onTokenHealthChangedMock(cb),
    getTokenHealth: (providerId: string) => getTokenHealthMock(providerId),
  },
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: (selector: (s: { currentProject: { id: string; path: string } }) => unknown) =>
    selector({ currentProject: { id: "proj-1", path: "/repo" } }),
}));

let resolvedProviderId = PROVIDER_ID;

vi.mock("@/hooks/useResolvedForgeProvider", () => ({
  useResolvedForgeProvider: () => ({
    entry: null,
    providerId: resolvedProviderId,
    resolvedVia: null,
    loading: false,
    refresh: () => {},
  }),
}));

import { useForgeTokenHealth, _resetForgeProviderMetaCacheForTest } from "../useForgeTokenHealth";
import { notify, _resetRateLimitBuckets, _resetCoalesceMap } from "@/lib/notify";
import {
  useForgeProviderHealthStore,
  DEFAULT_PROVIDER_HEALTH,
} from "@/store/forgeProviderHealthStore";
import { useNotificationHistoryStore } from "@/store/slices/notificationHistorySlice";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";

function payload(
  status: "unknown" | "healthy" | "unhealthy",
  providerId = PROVIDER_ID
): ForgeTokenHealthChangedPayload {
  return {
    providerId,
    isUnhealthy: status === "unhealthy",
    state: { status, tokenVersion: 0, checkedAt: 0 },
  };
}

function isUnhealthy(): boolean {
  return (
    useForgeProviderHealthStore.getState().providers[PROVIDER_ID]?.tokenUnhealthy ??
    DEFAULT_PROVIDER_HEALTH.tokenUnhealthy
  );
}

function attachToHost(id: string, hostName: string | null): void {
  window.__DAINTREE_HOST_ID__ = { id };
  setHostPlatformInfo({ hostName });
}

function activeTitles(): (string | undefined)[] {
  return useNotificationHistoryStore
    .getState()
    .entries.filter((e) => e.supersedeKey?.startsWith("forge-token:") && !e.archivedAt)
    .map((e) => e.title)
    .sort();
}

describe("useForgeTokenHealth", () => {
  afterEach(() => {
    delete window.__DAINTREE_HOST_ID__;
    _resetHostPlatformForTests();
  });

  beforeEach(() => {
    resolvedProviderId = PROVIDER_ID;
    healthListener = null;
    onTokenHealthChangedMock.mockClear();
    cleanupMock.mockClear();
    getTokenHealthMock
      .mockReset()
      .mockResolvedValue({ status: "unknown", tokenVersion: 0, checkedAt: 0 });
    _resetForgeProviderMetaCacheForTest();
    window.electron = {
      forge: {
        getProviders: vi.fn(async () => [
          {
            pluginId: "daintree.github",
            contribution: { id: "github", name: "GitHub", matches: ["github.com"] },
          },
          {
            pluginId: "acme.gitea",
            contribution: { id: "gitea", name: "Gitea", matches: ["gitea.acme.test"] },
          },
        ]),
      },
    } as unknown as typeof window.electron;
    useForgeProviderHealthStore.setState({ providers: {} });
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0 });
    // notify() runs for real here — keep toasts enabled (so a re-promotion
    // regression would actually mark `seenAsToast`) and clear cross-test
    // rate-limit / coalesce state.
    useNotificationSettingsStore.setState({ enabled: true });
    _resetRateLimitBuckets();
    _resetCoalesceMap();
  });

  it("subscribes on mount and cleans up on unmount", () => {
    const { unmount } = renderHook(() => useForgeTokenHealth());
    expect(onTokenHealthChangedMock).toHaveBeenCalledOnce();
    unmount();
    expect(cleanupMock).toHaveBeenCalledOnce();
  });

  it("stores the full token-health snapshot for reauth display", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() =>
      healthListener?.({
        providerId: PROVIDER_ID,
        isUnhealthy: true,
        state: {
          status: "unhealthy",
          tokenVersion: 3,
          checkedAt: 99,
          reauthUrl: "https://example.com/sso",
        },
      })
    );

    const slice = useForgeProviderHealthStore.getState().providers[PROVIDER_ID];
    expect(slice?.tokenHealth?.reauthUrl).toBe("https://example.com/sso");
  });

  it("resolves and stores provider registration metadata", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    const slice = useForgeProviderHealthStore.getState().providers[PROVIDER_ID];
    expect(slice?.providerName).toBe("GitHub");
    expect(slice?.pluginId).toBe("daintree.github");
  });

  it("clears the slice when state returns to healthy", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    expect(isUnhealthy()).toBe(true);

    act(() => healthListener?.(payload("healthy")));
    expect(isUnhealthy()).toBe(false);
  });

  it("adds an inbox entry exactly once per unhealthy transition", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    const entries = useNotificationHistoryStore.getState().entries;
    const healthEntries = entries.filter((e) => e.supersedeKey === SUPERSEDE_KEY);
    expect(healthEntries).toHaveLength(1);
  });

  it("writes an inbox-only backstop row with the provider display name that does not toast or count", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    const entry = useNotificationHistoryStore
      .getState()
      .entries.find((e) => e.supersedeKey === SUPERSEDE_KEY);
    expect(entry?.supersedeKey).toBe(SUPERSEDE_KEY);
    expect(entry?.title).toBe("GitHub token rejected");
    // Inbox-only backstop: must not surface as a toast, must not bump the badge.
    expect(entry?.seenAsToast).toBe(false);
    expect(entry?.countable).toBe(false);
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(0);
  });

  it("keeps a single active row when a higher-priority notify() with the same supersedeKey arrives", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    // Emit a high-priority notification sharing the supersedeKey through the
    // real notify() so this exercises supersedeKey forwarding end-to-end, not a
    // hand-rolled addEntry that could mask a notify() regression. (The toolbar
    // toast that used to do this was removed; the supersede mechanic it relied
    // on still must hold for any future same-key emitter.)
    act(() => {
      notify({
        type: "warning",
        priority: "high",
        title: "GitHub authentication required",
        message: "Reconnect in settings.",
        correlationId: `forge:token-expiry:${PROVIDER_ID}`,
        supersedeKey: SUPERSEDE_KEY,
      });
    });

    const active = useNotificationHistoryStore
      .getState()
      .entries.filter((e) => e.supersedeKey === SUPERSEDE_KEY && !e.archivedAt);
    expect(active).toHaveLength(1);
    expect(active[0]?.correlationId).toBe(`forge:token-expiry:${PROVIDER_ID}`);
  });

  it("does not re-promote the backstop into a toast on a second expiry cycle", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    // First cycle: backstop fires, then the toolbar path archives it.
    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    act(() => {
      notify({
        type: "warning",
        priority: "high",
        title: "GitHub authentication required",
        message: "Reconnect in settings.",
        correlationId: `forge:token-expiry:${PROVIDER_ID}`,
        supersedeKey: SUPERSEDE_KEY,
      });
    });
    act(() => healthListener?.(payload("healthy")));

    // Second expiry: the backstop must stay inbox-only — no un-snooze re-toast.
    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    // Inspect the freshly written, still-active backstop row. (Superseded rows
    // get `seenAsToast: true` flipped on archival — that's the resolved state,
    // not a toast — so the active row is the one that reflects re-promotion.)
    const active = useNotificationHistoryStore
      .getState()
      .entries.find(
        (e) =>
          e.supersedeKey === SUPERSEDE_KEY && e.title === "GitHub token rejected" && !e.archivedAt
      );
    expect(active).toBeDefined();
    expect(active?.seenAsToast).toBe(false);
  });

  it("writes the backstop row on an unhealthy initial replay (no live push)", async () => {
    getTokenHealthMock.mockResolvedValueOnce({
      status: "unhealthy",
      tokenVersion: 0,
      checkedAt: 0,
    });
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});
    await act(async () => {});

    const backstops = useNotificationHistoryStore
      .getState()
      .entries.filter((e) => e.supersedeKey === SUPERSEDE_KEY);
    expect(backstops).toHaveLength(1);
    expect(backstops[0]?.countable).toBe(false);
  });

  it("re-arms the inbox entry after recovery + a new failure", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    act(() => healthListener?.(payload("healthy")));
    await act(async () => {});
    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    // Two distinct "token rejected" warning rows were written — one per failure
    // cycle. (A recovery "token validated" row sits between them, also sharing
    // the supersedeKey, so filter by title to assert the re-arm specifically.)
    const rejected = useNotificationHistoryStore
      .getState()
      .entries.filter((e) => e.title === "GitHub token rejected");
    expect(rejected).toHaveLength(2);
  });

  it("emits an inbox-only recovery row on the unhealthy → healthy transition", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    act(() => healthListener?.(payload("healthy")));
    await act(async () => {});

    const recovery = useNotificationHistoryStore
      .getState()
      .entries.find((e) => e.title === "GitHub token validated");
    expect(recovery).toBeDefined();
    expect(recovery?.type).toBe("success");
    expect(recovery?.supersedeKey).toBe(SUPERSEDE_KEY);
    // Inbox-only acknowledgement: never a toast, never bumps the badge.
    expect(recovery?.seenAsToast).toBe(false);
    expect(recovery?.countable).toBe(false);
    expect(useNotificationHistoryStore.getState().unreadCount).toBe(0);

    // The recovery row supersedes the warning, leaving one active row.
    const active = useNotificationHistoryStore
      .getState()
      .entries.filter((e) => e.supersedeKey === SUPERSEDE_KEY && !e.archivedAt);
    expect(active).toHaveLength(1);
    expect(active[0]?.title).toBe("GitHub token validated");
  });

  it("does not emit a recovery row for a healthy state with no prior failure", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("healthy")));
    await act(async () => {});

    const entries = useNotificationHistoryStore.getState().entries;
    expect(entries.filter((e) => e.supersedeKey === SUPERSEDE_KEY)).toHaveLength(0);
  });

  it("does not call a cleared token working again, but acknowledges the next one that is", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    for (const reset of [payload("unknown"), { providerId: PROVIDER_ID, isUnhealthy: false }]) {
      act(() => healthListener?.(payload("unhealthy")));
      await act(async () => {});
      act(() => healthListener?.(reset));
      await act(async () => {});
      expect(isUnhealthy()).toBe(false);
      expect(activeTitles()).toEqual(["GitHub token rejected"]);
    }

    act(() => healthListener?.(payload("healthy")));
    await act(async () => {});
    expect(activeTitles()).toEqual(["GitHub token validated"]);
  });

  it("files the replacement's rejection even when the first row was dismissed", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});
    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    useNotificationHistoryStore.setState({ entries: [], unreadCount: 0 });

    act(() => healthListener?.(payload("unknown")));
    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    expect(activeTitles()).toEqual(["GitHub token rejected"]);
  });

  it.each([
    ["studio-01", "studio-01"],
    ["attic", "attic"],
    // Until the host reports its name, its id stands in.
    [null, "host-a"],
  ])("names the remote host in both rows (name %s)", async (hostName, shown) => {
    resolvedProviderId = GITEA_ID;
    attachToHost("host-a", hostName);
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy", GITEA_ID)));
    await act(async () => {});
    expect(activeTitles()).toEqual([`Gitea token rejected on ${shown}`]);

    act(() => healthListener?.(payload("healthy", GITEA_ID)));
    await act(async () => {});
    expect(activeTitles()).toEqual([`Gitea token validated on ${shown}`]);
  });

  it("names no host for GitHub's token, which is this computer's in every window", async () => {
    attachToHost("host-a", "studio-01");
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});
    expect(activeTitles()).toEqual(["GitHub token rejected"]);
  });

  it("says what to do about it without claiming an expiry", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    const [row] = useNotificationHistoryStore.getState().entries;
    expect(row).toMatchObject({
      type: "warning",
      title: "GitHub token rejected",
      message: "Reconnect to restore GitHub features.",
    });
  });

  /** A view is a renderer of its own, sharing only the persisted inbox. */
  async function inAnotherView(
    hostId: string | null,
    statuses: ("healthy" | "unhealthy")[],
    checkedAt = 0,
    providerId = GITEA_ID
  ): Promise<void> {
    resolvedProviderId = providerId;
    useForgeProviderHealthStore.setState({ providers: {} });
    if (hostId === null) delete window.__DAINTREE_HOST_ID__;
    else attachToHost(hostId, "studio");
    const view = renderHook(() => useForgeTokenHealth());
    await act(async () => {});
    for (const status of statuses) {
      act(() =>
        healthListener?.({
          providerId,
          isUnhealthy: status === "unhealthy",
          state: { status, tokenVersion: 1, checkedAt },
        })
      );
      await act(async () => {});
    }
    view.unmount();
  }

  it("leaves one machine's row alone when another's token recovers, even under the same name", async () => {
    await inAnotherView(null, ["unhealthy"]);
    await inAnotherView("host-a", ["unhealthy"]);
    await inAnotherView("host-b", ["unhealthy", "healthy"]);
    expect(activeTitles()).toEqual([
      "Gitea token rejected",
      "Gitea token rejected on studio",
      "Gitea token validated on studio",
    ]);
  });

  it("files one row for a verdict every view of a machine hears", async () => {
    await inAnotherView("host-a", ["unhealthy"], 1_000);
    await inAnotherView("host-a", ["unhealthy"], 1_000);
    expect(useNotificationHistoryStore.getState().entries).toHaveLength(1);

    await inAnotherView("host-b", ["unhealthy"], 1_000);
    await inAnotherView("host-a", ["unhealthy"], 2_000);
    expect(useNotificationHistoryStore.getState().entries).toHaveLength(3);
  });

  it("files one GitHub row for a verdict this computer's views hear, whichever host they show", async () => {
    await inAnotherView(null, ["unhealthy"], 1_000, PROVIDER_ID);
    await inAnotherView("host-a", ["unhealthy"], 1_000, PROVIDER_ID);
    await inAnotherView("host-b", ["unhealthy"], 1_000, PROVIDER_ID);
    expect(activeTitles()).toEqual(["GitHub token rejected"]);
  });

  /** Holds the provider's name back, so a row waits on it, until the returned call. */
  function holdProviderName(): () => Promise<void> {
    const providers = window.electron.forge.getProviders();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    window.electron.forge.getProviders = () => held.then(() => providers);
    return () => act(async () => release());
  }

  it("files nothing for a rejection that was over before its row could be filed", async () => {
    const releaseName = holdProviderName();
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    act(() => healthListener?.(payload("healthy")));
    await releaseName();
    await act(async () => {});
    expect(useNotificationHistoryStore.getState().entries).toEqual([]);
  });

  it("keeps a rejection whose project switched to another forge before the row was filed", async () => {
    const releaseName = holdProviderName();
    getTokenHealthMock.mockResolvedValue(null);
    const { rerender } = renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    resolvedProviderId = "daintree.gitlab.gitlab";
    rerender();
    await releaseName();
    await act(async () => {});
    expect(getTokenHealthMock).toHaveBeenLastCalledWith("daintree.gitlab.gitlab");
    expect(activeTitles()).toEqual(["GitHub token rejected"]);
  });

  it("does not emit a recovery row when unmounted before the async notify runs", async () => {
    const { unmount } = renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    await act(async () => {});

    // Recovery fires async (awaits resolveProviderMeta). Unmount sets the
    // cancelled flag before the listener's then() runs, so no row appears.
    act(() => healthListener?.(payload("healthy")));
    unmount();
    await act(async () => {});

    const recovery = useNotificationHistoryStore
      .getState()
      .entries.find((e) => e.title === "GitHub token validated");
    expect(recovery).toBeUndefined();
  });

  it("replays initial state on mount via getTokenHealth for the resolved provider", async () => {
    getTokenHealthMock.mockResolvedValueOnce({
      status: "unhealthy",
      tokenVersion: 0,
      checkedAt: 0,
    });
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    expect(getTokenHealthMock).toHaveBeenCalledWith(PROVIDER_ID);
    expect(isUnhealthy()).toBe(true);
  });

  it("tolerates a null replay (provider reports no health state)", async () => {
    getTokenHealthMock.mockResolvedValueOnce(null);
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    expect(isUnhealthy()).toBe(false);
  });

  it("ignores payloads delivered after unmount", async () => {
    const { unmount } = renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    unmount();
    act(() => healthListener?.(payload("unhealthy")));

    // The slice should remain false because the cancelled flag short-circuits apply().
    // (Note: cleanup() is called too, but our mock retains the listener reference for testing.)
    expect(isUnhealthy()).toBe(false);
  });

  it("clears the slice when payload status is unknown", async () => {
    renderHook(() => useForgeTokenHealth());
    await act(async () => {});

    act(() => healthListener?.(payload("unhealthy")));
    expect(isUnhealthy()).toBe(true);

    act(() => healthListener?.(payload("unknown")));
    expect(isUnhealthy()).toBe(false);
  });

  it("ignores a stale initial-replay response when a live push has already arrived", async () => {
    let resolveReplay!: (state: ForgeTokenHealthState | null) => void;
    getTokenHealthMock.mockImplementationOnce(
      () =>
        new Promise<ForgeTokenHealthState | null>((resolve) => {
          resolveReplay = resolve;
        })
    );

    renderHook(() => useForgeTokenHealth());
    // Subscribe is sync; let the hook attach.
    await act(async () => {});

    // Live push lands first.
    act(() => healthListener?.(payload("unhealthy")));
    expect(isUnhealthy()).toBe(true);

    // Now the slow replay resolves with stale data — must NOT overwrite the live state.
    await act(async () => {
      resolveReplay({ status: "healthy", tokenVersion: 0, checkedAt: 0 });
    });
    expect(isUnhealthy()).toBe(true);
  });
});
