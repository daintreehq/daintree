// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeRepositoryStats } from "@shared/types/ipc/forge";

const PROVIDER_ID = "test.forge.provider";

const {
  getCurrentMock,
  onSwitchMock,
  getRepoStatsMock,
  getFirstPageCacheMock,
  onRateLimitChangedMock,
  onRepoStatsAndPageUpdatedMock,
  onRepoCountsUpdatedMock,
  getCurrentUserMock,
  getRepoKeyMock,
} = vi.hoisted(() => ({
  getCurrentMock: vi.fn(),
  onSwitchMock: vi.fn(),
  getRepoStatsMock: vi.fn(),
  getFirstPageCacheMock: vi.fn().mockResolvedValue(null),
  onRateLimitChangedMock: vi.fn<(cb: (payload: unknown) => void) => () => void>(() => () => {}),
  onRepoStatsAndPageUpdatedMock: vi.fn<(cb: (payload: unknown) => void) => () => void>(
    () => () => {}
  ),
  onRepoCountsUpdatedMock: vi.fn<(cb: (payload: unknown) => void) => () => void>(() => () => {}),
  getCurrentUserMock: vi.fn(),
  getRepoKeyMock: vi.fn(),
}));

vi.mock("@/clients", () => ({
  projectClient: {
    getCurrent: getCurrentMock,
    onSwitch: onSwitchMock,
  },
}));

vi.mock("@/clients/forgeClient", () => ({
  forgeClient: {
    getRepoStats: getRepoStatsMock,
    getFirstPageCache: getFirstPageCacheMock,
    onRateLimitChanged: onRateLimitChangedMock,
    onRepoStatsAndPageUpdated: onRepoStatsAndPageUpdatedMock,
    onRepoCountsUpdated: onRepoCountsUpdatedMock,
    getCurrentUser: getCurrentUserMock,
    getRepoKey: getRepoKeyMock,
  },
}));

// The hook reads only `currentProject.id` from the store — to resolve the forge
// provider and gate polling. The persisted counts it seeds from (#11078) come
// off the project returned by `projectClient.getCurrent()`, which is main's
// authoritative row, so seed tests drive `getCurrentMock` rather than this.
const { currentProjectRef } = vi.hoisted(() => ({
  currentProjectRef: { current: { id: "test-project" } as { id: string } | null },
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: (selector: (s: { currentProject: { id: string } | null }) => unknown) =>
    selector({ currentProject: currentProjectRef.current }),
}));

// The hook reads the main worktree's ahead/behind counts off the per-project
// worktree store to drive local-git-signal rechecks (#11151). Mock the store
// hook so `renderHook` doesn't need a real `WorktreeStoreProvider`; tests mutate
// `worktreeStateRef.current` and `rerender()` to simulate git movement.
const { worktreeStateRef } = vi.hoisted(() => ({
  worktreeStateRef: {
    current: { worktrees: new Map<string, Record<string, unknown>>() },
  },
}));

vi.mock("@/hooks/useWorktreeStore", () => ({
  useWorktreeStore: (selector: (s: unknown) => unknown) => selector(worktreeStateRef.current),
}));

const { resolvedProviderRef, makeResolvedProvider } = vi.hoisted(() => {
  const makeResolvedProvider = (providerId: string | null) => ({
    entry: providerId
      ? { pluginId: "test.forge", contribution: { id: "provider", name: "Test Forge" } }
      : null,
    providerId,
    resolvedVia: providerId ? "hostname" : null,
    loading: false,
    refresh: () => {},
  });
  return {
    makeResolvedProvider,
    resolvedProviderRef: { current: makeResolvedProvider("test.forge.provider") },
  };
});

// Whether this machine has paired a host — what turns sharing on in a local
// view (#14199).
const { pairedHostRef } = vi.hoisted(() => ({ pairedHostRef: { current: false } }));

vi.mock("@/components/Hosts/hostList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/Hosts/hostList")>()),
  hasRemoteHosts: () => pairedHostRef.current,
}));

vi.mock("@/hooks/useResolvedForgeProvider", () => ({
  useResolvedForgeProvider: () => resolvedProviderRef.current,
}));

import {
  useRepositoryStats,
  FRESH_THRESHOLD_MS,
  PERSISTENT_ERROR_MS,
  _resetSwitchBackCacheForTests,
} from "../useRepositoryStats";
import { _resetPollingLifecycleForTests } from "../usePollingLifecycle";
import { useSystemWakeStore } from "@/store/systemWakeStore";
import {
  _resetForTests as resetForgeResourceCache,
  buildCacheKey,
  getCache,
  setCache,
} from "@/lib/forgeResourceCache";
import type { Issue, PR } from "@shared/types/forge";
import { publishSharedRepoStats, readSharedRepoStats } from "@/lib/sharedRepoStats";

function createDeferred<T>() {
  let resolve: (value: T) => void;
  let reject: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve: resolve!, reject: reject! };
}

// Real-timer wait — the debounce and poll lifecycle in this hook use real
// timers throughout this file (fake timers deadlock the poll loop), so signal
// tests wait past the 1s debounce (LOCAL_GIT_SIGNAL_REFRESH_DEBOUNCE_MS) with a
// real delay to assert a flush fired (or, with a negative assertion, didn't).
function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Point the mocked worktree store at a single main worktree carrying the given
// ahead/behind counts. `undefined` counts model an absent upstream (the field
// is optional in WorktreeSnapshot); a distinct `id` models a project switch.
function setMainWorktreeCounts(counts: { ahead?: number; behind?: number; id?: string }) {
  const id = counts.id ?? "/repo";
  worktreeStateRef.current = {
    worktrees: new Map<string, Record<string, unknown>>([
      [
        id,
        {
          id,
          path: id,
          name: "repo",
          isCurrent: true,
          isMainWorktree: true,
          worktreeId: id,
          aheadCount: counts.ahead,
          behindCount: counts.behind,
        },
      ],
    ]),
  };
}

describe("useRepositoryStats", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations — restore the null default so a
    // test that sets a bootstrap payload via mockResolvedValue can't leak it
    // into later tests' cold-start hydration.
    getFirstPageCacheMock.mockResolvedValue(null);
    resolvedProviderRef.current = makeResolvedProvider("test.forge.provider");
    pairedHostRef.current = false;
    _resetPollingLifecycleForTests();
    _resetSwitchBackCacheForTests();
    // Reset the mocked worktree store so a prior test's main-worktree counts
    // can't leak in as a spurious first-render baseline / delta.
    worktreeStateRef.current = { worktrees: new Map() };
    currentProjectRef.current = { id: "test-project" };
    useSystemWakeStore.setState({
      wakeEpoch: 0,
      lastSleepDuration: 0,
      isWakeRevalidating: false,
    });
  });

  it("asks for the stats again when this project's forge binding is saved", async () => {
    const listeners = new Set<(payload: { projectId: string }) => void>();
    const previousElectron = window.electron;
    Object.defineProperty(window, "electron", {
      writable: true,
      configurable: true,
      value: {
        forge: {
          onRemoteChanged: (callback: (payload: { projectId: string }) => void) => {
            listeners.add(callback);
            return () => listeners.delete(callback);
          },
        },
      },
    });
    try {
      getCurrentMock.mockResolvedValue({ id: "test-project", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      } satisfies ForgeRepositoryStats);

      const { unmount } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // Another project's save says nothing about this one's counts.
      await act(async () => {
        for (const listener of listeners) listener({ projectId: "other-project" });
        await Promise.resolve();
      });
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        for (const listener of listeners) listener({ projectId: "test-project" });
        await Promise.resolve();
      });
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(2));

      unmount();
      expect(listeners.size).toBe(0);
    } finally {
      Object.defineProperty(window, "electron", {
        writable: true,
        configurable: true,
        value: previousElectron,
      });
    }
  });

  describe("issues bound to another tracker (#16944)", () => {
    const fresh: ForgeRepositoryStats = {
      commitCount: 5,
      issueCount: 3,
      prCount: 1,
      loading: false,
      stale: false,
      lastUpdated: 1000,
      issueStale: false,
    };

    beforeEach(() => {
      getCurrentMock.mockResolvedValue({ id: "test-project", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
    });

    it("takes the tracker's clean count even when the code forge's half failed", async () => {
      getRepoStatsMock
        .mockResolvedValueOnce(fresh)
        .mockResolvedValueOnce({
          ...fresh,
          issueCount: 0,
          stale: true,
          error: "Cannot reach GitHub. Check your internet connection.",
        })
        .mockResolvedValueOnce({
          ...fresh,
          issueCount: null,
          stale: true,
          issueStale: true,
          issueError: "Couldn't reach Linear",
        });

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.issueCount).toBe(3));

      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.stats?.issueCount).toBe(0);
      expect(result.current.stats?.issueStale).toBe(false);

      // The clean 0 is now what a failed tracker read falls back to, not the 3.
      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.stats?.issueCount).toBe(0);
    });

    it("stops calling the tracker's count fresh once a fetch throws", async () => {
      getRepoStatsMock
        .mockResolvedValueOnce(fresh)
        .mockRejectedValueOnce(new Error("IPC channel closed"));

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.issueStale).toBe(false));

      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.error).toBe("IPC channel closed");
      expect(result.current.stats?.issueCount).toBe(3);
      expect(result.current.stats?.issueStale).toBeUndefined();
    });
  });

  it("force-fetches when daintree:refresh-sidebar event is dispatched", async () => {
    const project = { id: "project-a", path: "/repo/a" };
    getCurrentMock.mockResolvedValue(project);
    onSwitchMock.mockReturnValue(() => {});

    const stats: ForgeRepositoryStats = {
      commitCount: 5,
      issueCount: 2,
      prCount: 1,
      loading: false,
      stale: false,
      lastUpdated: 1000,
    };
    getRepoStatsMock.mockResolvedValue(stats);

    renderHook(() => useRepositoryStats());

    await waitFor(() => {
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent("daintree:refresh-sidebar"));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      expect(getRepoStatsMock.mock.calls[1]?.[1]).toBe(true);
    });
  });

  describe("refetch on provider resolution", () => {
    it("refetches immediately when the provider resolves after a provider-less snapshot", async () => {
      resolvedProviderRef.current = makeResolvedProvider(null);
      getCurrentMock.mockResolvedValue({ id: "project-a", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      // Provider-less commit-only snapshot: null counts, no error, no lastUpdated.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: null,
        prCount: null,
        loading: false,
      });

      const { result, rerender } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(result.current.stats).not.toBeNull();
      });
      expect(result.current.stats?.issueCount).toBeNull();

      // Provider resolves (plugin activated/enabled mid-session) — counts are
      // now fetchable, so the hook must not wait out the 30s poll interval.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 4,
        prCount: 2,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      });
      resolvedProviderRef.current = makeResolvedProvider("test.forge.provider");
      rerender();

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(4);
        expect(result.current.stats?.prCount).toBe(2);
      });
    });

    it("refetches when a provider-less fetch lands after the provider resolves (in-flight race)", async () => {
      resolvedProviderRef.current = makeResolvedProvider(null);
      getCurrentMock.mockResolvedValue({ id: "project-a", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      const deferred = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValueOnce(deferred.promise);

      const { result, rerender } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      });

      // Provider resolves while the provider-less fetch is still in flight —
      // at this instant no result has been applied, so a transition-only
      // trigger would miss the refetch entirely.
      resolvedProviderRef.current = makeResolvedProvider("test.forge.provider");
      rerender();

      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 4,
        prCount: 2,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      });
      await act(async () => {
        deferred.resolve({
          commitCount: 5,
          issueCount: null,
          prCount: null,
          loading: false,
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(4);
      });
    });

    it("caps the corrective refetch at one per provider resolution", async () => {
      resolvedProviderRef.current = makeResolvedProvider(null);
      getCurrentMock.mockResolvedValue({ id: "project-a", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      // Structurally provider-less repo: every fetch keeps returning the
      // commit-only snapshot even though a provider is resolved.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: null,
        prCount: null,
        loading: false,
      });

      const { result, rerender } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(result.current.stats).not.toBeNull();
      });

      resolvedProviderRef.current = makeResolvedProvider("test.forge.provider");
      rerender();

      // The corrective refetch fires once; its provider-less result must not
      // trigger another round.
      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
    });

    it("does not refetch on provider resolve when a dated result is already applied", async () => {
      resolvedProviderRef.current = makeResolvedProvider(null);
      getCurrentMock.mockResolvedValue({ id: "project-a", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      const { result, rerender } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(2);
      });

      resolvedProviderRef.current = makeResolvedProvider("test.forge.provider");
      rerender();

      // The applied result carries a fetch time, so the regular schedule is
      // already serving data — the resolve must not fire an extra fetch.
      await act(async () => {
        await Promise.resolve();
      });
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("isTokenError", () => {
    const tokenErrorMessages = ["GitHub token not configured. Set it in Settings."];

    it.each(tokenErrorMessages)("returns isTokenError=true for error: %s", async (errorMsg) => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: null,
        error: errorMsg,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.isTokenError).toBe(true);
        expect(result.current.error).toBe(errorMsg);
      });
    });

    it("returns isTokenError=false for non-token errors", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: null,
        error: "Network timeout",
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.isTokenError).toBe(false);
        expect(result.current.error).toBe("Network timeout");
      });
    });

    it("resets isTokenError when error clears on successful fetch", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValueOnce({
        commitCount: 0,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: null,
        error: "GitHub token not configured. Set it in Settings.",
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.isTokenError).toBe(true);
      });

      getRepoStatsMock.mockResolvedValueOnce({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      });

      await act(async () => {
        await result.current.refresh({ force: true });
      });

      await waitFor(() => {
        expect(result.current.isTokenError).toBe(false);
        expect(result.current.error).toBeNull();
      });
    });
  });

  it("queues a refetch on project switch when an earlier fetch is still in flight", async () => {
    let currentProject = { id: "project-a", path: "/repo/a" };
    getCurrentMock.mockImplementation(async () => currentProject);

    let switchHandler: (() => void) | undefined;
    onSwitchMock.mockImplementation((callback: () => void) => {
      switchHandler = callback;
      return () => {};
    });

    const slowA = createDeferred<ForgeRepositoryStats>();
    const statsA: ForgeRepositoryStats = {
      commitCount: 10,
      issueCount: 1,
      prCount: 1,
      loading: false,
      stale: false,
      lastUpdated: 1000,
    };
    const statsB: ForgeRepositoryStats = {
      commitCount: 77,
      issueCount: 2,
      prCount: 3,
      loading: false,
      stale: false,
      lastUpdated: 2000,
    };

    getRepoStatsMock.mockImplementationOnce(() => slowA.promise).mockResolvedValueOnce(statsB);

    const { result } = renderHook(() => useRepositoryStats());

    await waitFor(() => {
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      expect(getRepoStatsMock.mock.calls[0]?.[0]).toBe("/repo/a");
    });

    currentProject = { id: "project-b", path: "/repo/b" };
    act(() => {
      switchHandler?.();
    });

    await act(async () => {
      slowA.resolve(statsA);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      expect(getRepoStatsMock.mock.calls[1]?.[0]).toBe("/repo/b");
      expect(result.current.stats?.commitCount).toBe(77);
    });
  });

  describe("cross-project guard + switch-back reuse (issue #10761)", () => {
    function freshStats(overrides: Partial<ForgeRepositoryStats>): ForgeRepositoryStats {
      return {
        commitCount: 0,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: Date.now(),
        ...overrides,
      };
    }

    // The polling lifecycle serializes fetches: a switch while a fetch is in
    // flight queues the next fetch (rather than running concurrently), so the
    // previous project's request resolves first and must bail before applying.
    it("does not leak an in-flight previous-project error onto the new project", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const slowA = createDeferred<ForgeRepositoryStats>();
      const statsB = freshStats({ commitCount: 22, issueCount: 2, prCount: 2 });
      getRepoStatsMock.mockImplementationOnce(() => slowA.promise).mockResolvedValueOnce(statsB);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // Switch to B while A's fetch is still pending, then let A fail. A's
      // error must be discarded; the queued B fetch then loads cleanly.
      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await act(async () => {
        slowA.reject(new Error("Project A network failure"));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
        expect(result.current.stats?.commitCount).toBe(22);
        expect(result.current.error).toBeNull();
        expect(result.current.freshnessLevel).not.toBe("errored");
      });
    });

    it("does not leak an in-flight previous-project success onto the new project", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const slowA = createDeferred<ForgeRepositoryStats>();
      const statsA = freshStats({ commitCount: 11, issueCount: 9, prCount: 9 });
      const statsB = freshStats({ commitCount: 22, issueCount: 2, prCount: 2 });
      getRepoStatsMock.mockImplementationOnce(() => slowA.promise).mockResolvedValueOnce(statsB);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await act(async () => {
        slowA.resolve(statsA);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
        expect(result.current.stats?.commitCount).toBe(22);
      });
      // A's stale counts never surfaced on B.
      expect(result.current.stats?.issueCount).toBe(2);
    });

    it("restores cached stats and skips the network revalidation when switching back within FRESH_THRESHOLD_MS (#10765)", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const now = Date.now();
      const statsA = freshStats({ commitCount: 7, issueCount: 4, prCount: 3, lastUpdated: now });
      const statsB = freshStats({ commitCount: 12, issueCount: 1, prCount: 1, lastUpdated: now });

      getRepoStatsMock.mockResolvedValueOnce(statsA).mockResolvedValueOnce(statsB);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      // Switch back to A within the freshness window — cached counts restore
      // immediately, the skeleton never shows. Before #10765 a reactivation
      // here fired a third getRepoStats call (the redundant revalidation that,
      // under rapid switching, bursts past the IPC rate limiter and paints the
      // red toolbar error). Now the fresh cache short-circuits the network:
      // getRepoStats stays at 2 total.
      currentProject = { id: "a", path: "/repo/a" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => {
        expect(result.current.stats?.commitCount).toBe(7);
        expect(result.current.loading).toBe(false);
      });
      // Flush any queued/drained reactivation fetch to prove none fires.
      await act(async () => {
        await Promise.resolve();
      });
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
    });

    it("keeps a cached view's unchanged commit count visible while switch-back revalidates", async () => {
      const project = { id: "a", path: "/repo/a" };
      const delayedCurrent = createDeferred<typeof project>();
      getCurrentMock.mockResolvedValueOnce(project);
      let switchHandler:
        | ((payload?: { project: typeof project; switchId: string }) => void)
        | undefined;
      onSwitchMock.mockImplementation((cb: typeof switchHandler) => {
        switchHandler = cb;
        return () => {};
      });

      const stats = freshStats({
        commitCount: 19_488,
        issueCount: 5,
        prCount: 1,
        lastUpdated: Date.now(),
      });
      getRepoStatsMock.mockResolvedValue(stats);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(19_488));

      getCurrentMock.mockImplementationOnce(() => delayedCurrent.promise);
      act(() => {
        switchHandler?.({ project, switchId: "switch-back-a" });
      });

      expect(result.current.stats?.commitCount).toBe(19_488);
      expect(result.current.loading).toBe(false);

      await act(async () => {
        delayedCurrent.resolve(project);
        await delayedCurrent.promise;
      });

      expect(result.current.stats?.commitCount).toBe(19_488);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    it("skips the network even when both project-switch and visibility reactivations fire (#10765)", async () => {
      // Production per-view reality: reactivating a backgrounded WebContentsView
      // fires BOTH onProjectSwitch and visibilitychange, each a reactivation
      // fetch. With fresh cached data neither should hit the network — this is
      // the exact double-trigger that bursts the rate limiter on rapid switching.
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const now = Date.now();
      const statsA = freshStats({ commitCount: 7, issueCount: 4, prCount: 3, lastUpdated: now });
      const statsB = freshStats({ commitCount: 12, issueCount: 1, prCount: 1, lastUpdated: now });
      getRepoStatsMock.mockResolvedValueOnce(statsA).mockResolvedValueOnce(statsB);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      // Switch back to A and fire both reactivation triggers in one tick.
      currentProject = { id: "a", path: "/repo/a" };
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      await act(async () => {
        switchHandler?.();
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });

      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));
      await act(async () => {
        await Promise.resolve();
      });
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
    });

    it("still force-fetches on a manual refresh after a fresh reactivation (#10765)", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const now = Date.now();
      const statsA = freshStats({ commitCount: 7, issueCount: 4, prCount: 3, lastUpdated: now });
      const statsB = freshStats({ commitCount: 12, issueCount: 1, prCount: 1, lastUpdated: now });
      const statsARefreshed = freshStats({
        commitCount: 9,
        issueCount: 6,
        prCount: 4,
        lastUpdated: now + 1,
      });
      getRepoStatsMock
        .mockResolvedValueOnce(statsA)
        .mockResolvedValueOnce(statsB)
        .mockResolvedValueOnce(statsARefreshed);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      // Fresh reactivation back to A — restores cache, no network.
      currentProject = { id: "a", path: "/repo/a" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);

      // A manual refresh is forced and reason 'manual' — it must always hit the
      // network, never short-circuit on freshness.
      await act(async () => {
        await result.current.refresh({ force: true });
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(9));
      expect(getRepoStatsMock).toHaveBeenCalledTimes(3);
      expect(getRepoStatsMock.mock.calls[2]?.[1]).toBe(true);
    });

    it("never paints an error under rapid dual-trigger switching once data is cached (#10765)", async () => {
      // Closest reproduction of the production failure: each switch fires both
      // onProjectSwitch and visibilitychange, and the IPC layer rejects once a
      // burst exceeds the 10-calls/10s limiter. With freshness short-circuiting,
      // only the two cold loads reach the network, so the burst never trips it.
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const now = Date.now();
      let callCount = 0;
      getRepoStatsMock.mockImplementation(async (path: string) => {
        callCount += 1;
        if (callCount > 10) throw new Error("RATE_LIMITED: too many requests");
        return freshStats({ commitCount: path === "/repo/a" ? 7 : 12, lastUpdated: now });
      });

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));

      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      const sequence = ["/repo/b", "/repo/a", "/repo/b", "/repo/a", "/repo/b", "/repo/a"];
      for (const path of sequence) {
        currentProject = { id: path, path };
        await act(async () => {
          switchHandler?.();
          document.dispatchEvent(new Event("visibilitychange"));
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      await waitFor(() => expect(result.current.stats).not.toBeNull());
      // Only the two cold loads (A, then B) hit the network; every subsequent
      // reactivation restores fresh cache and short-circuits.
      expect(callCount).toBeLessThanOrEqual(3);
      expect(result.current.error).toBeNull();
      expect(result.current.freshnessLevel).not.toBe("errored");
    });

    it("skips the network when reactivation triggers arrive in separate ticks (#10765)", async () => {
      // The same-tick dual-trigger test guarantees queue coalescing; this one
      // proves the short-circuit also holds when onProjectSwitch and
      // visibilitychange land in distinct macrotasks (no coalescing).
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const now = Date.now();
      const statsA = freshStats({ commitCount: 7, issueCount: 4, prCount: 3, lastUpdated: now });
      const statsB = freshStats({ commitCount: 12, issueCount: 1, prCount: 1, lastUpdated: now });
      getRepoStatsMock.mockResolvedValueOnce(statsA).mockResolvedValueOnce(statsB);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      // Switch back to A — fire the two triggers in separate act() ticks.
      currentProject = { id: "a", path: "/repo/a" };
      await act(async () => {
        switchHandler?.();
        await Promise.resolve();
      });
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });

      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));
      await act(async () => {
        await Promise.resolve();
      });
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
    });

    it("does not reuse cached stats when switching back after FRESH_THRESHOLD_MS", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      // A's stats are older than the fresh window (but still within aging, so
      // the entry survives eviction) — switch-back must not restore them.
      const staleAge = Date.now() - (FRESH_THRESHOLD_MS + 5_000);
      const statsA = freshStats({ commitCount: 7, lastUpdated: staleAge });
      const statsB = freshStats({ commitCount: 12 });
      const slowA2 = createDeferred<ForgeRepositoryStats>();

      getRepoStatsMock
        .mockResolvedValueOnce(statsA)
        .mockResolvedValueOnce(statsB)
        .mockImplementationOnce(() => slowA2.promise);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(7));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      // Switch back to A — its cache entry is past FRESH_THRESHOLD_MS, so the
      // hook clears to a skeleton and refetches.
      currentProject = { id: "a", path: "/repo/a" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => {
        expect(result.current.stats).toBeNull();
        expect(result.current.loading).toBe(true);
      });

      await act(async () => {
        slowA2.resolve(freshStats({ commitCount: 9, issueCount: 4, prCount: 2 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(9));
    });

    it("never restores a previous error on switch-back (errors are not cached)", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const erroredA = freshStats({
        commitCount: 0,
        issueCount: null,
        prCount: null,
        stale: true,
        error: "Token expired",
      });
      const statsB = freshStats({ commitCount: 12 });
      const freshA = freshStats({ commitCount: 5, issueCount: 2, prCount: 1 });

      getRepoStatsMock
        .mockResolvedValueOnce(erroredA)
        .mockResolvedValueOnce(statsB)
        .mockResolvedValueOnce(freshA);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.error).toBe("Token expired"));

      currentProject = { id: "b", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      // Switch back to A — the errored result was never cached, so a fresh fetch
      // runs and the error does not reappear.
      currentProject = { id: "a", path: "/repo/a" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(3);
        expect(result.current.stats?.commitCount).toBe(5);
        expect(result.current.error).toBeNull();
      });
    });

    it("evicts the oldest cache entry once the cap is exceeded", async () => {
      // Cap is 20 entries. Loading 21 distinct projects evicts the oldest
      // (smallest lastUpdated), so switching back to it can no longer restore
      // from cache and must refetch with a skeleton.
      let currentProject = { id: "p0", path: "/repo/p0" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      const base = Date.now();
      let tick = 0;
      getRepoStatsMock.mockImplementation(async () => {
        tick += 1;
        return freshStats({ commitCount: tick, lastUpdated: base + tick });
      });

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(1));

      // Load 20 more distinct projects (p1..p20) → 21 total, evicting p0.
      for (let i = 1; i <= 20; i++) {
        currentProject = { id: `p${i}`, path: `/repo/p${i}` };
        act(() => {
          switchHandler?.();
        });
        await waitFor(() => expect(result.current.stats?.commitCount).toBe(i + 1));
      }

      // Switch back to p0 — its entry was evicted, so it refetches with a
      // skeleton instead of restoring instantly.
      const slowP0 = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockImplementationOnce(() => slowP0.promise);
      currentProject = { id: "p0", path: "/repo/p0" };
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => {
        expect(result.current.stats).toBeNull();
        expect(result.current.loading).toBe(true);
      });

      await act(async () => {
        slowP0.resolve(freshStats({ commitCount: 999 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(999));
    });
  });

  describe("onRepoCountsUpdated push (issue #10122)", () => {
    function countsPayload(
      projectPath: string,
      stats: ForgeRepositoryStats,
      fetchedAt = Date.now()
    ) {
      return { providerId: PROVIDER_ID, projectPath, stats, fetchedAt };
    }

    it("applies count-only pushed stats for the current project", async () => {
      const project = { id: "p", path: "/repo/counts" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoCountsUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(2);
      });

      const pushedStats: ForgeRepositoryStats = {
        commitCount: 5,
        issueCount: 7,
        prCount: 3,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(countsPayload(project.path, pushedStats, 2000));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(7);
        expect(result.current.stats?.prCount).toBe(3);
        expect(result.current.lastUpdated).toBe(2000);
      });
    });

    it("marks diverged open list entries stale on a count push without removing rows (count buster)", async () => {
      const project = { id: "p", path: "/repo/buster" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: 2,
        prCount: 3,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoCountsUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const prsKey = buildCacheKey(project.path, "pr", "open", "created");
      const row: Issue = {
        number: 1,
        title: "t",
        body: "",
        url: "",
        state: "open",
        rawState: "OPEN",
        author: { login: "u", avatarUrl: "", rawData: null },
        assignees: [],
        labels: [],
        commentCount: 0,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      };
      setCache(issuesKey, {
        items: [row],
        nextCursor: null,
        hasMore: false,
        timestamp: Date.now(),
        countAtWrite: 2,
      });
      setCache(prsKey, {
        items: [row],
        nextCursor: null,
        hasMore: false,
        timestamp: Date.now(),
        countAtWrite: 3,
      });

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(2);
      });

      // Issue count moved 2 → 7; PR count is unchanged at 3.
      await act(async () => {
        pushHandler?.(
          countsPayload(project.path, {
            commitCount: 0,
            issueCount: 7,
            prCount: 3,
            loading: false,
            stale: false,
            lastUpdated: 2000,
          })
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(getCache(issuesKey)?.stale).toBe(true);
      });
      expect(getCache(issuesKey)?.items).toHaveLength(1);
      expect(getCache(prsKey)?.stale).toBeUndefined();
    });

    it("ignores count pushes for a different project", async () => {
      const project = { id: "p", path: "/repo/current" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoCountsUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(2);
      });

      await act(async () => {
        pushHandler?.(
          countsPayload("/repo/other", {
            commitCount: 0,
            issueCount: 99,
            prCount: 99,
            loading: false,
            stale: false,
            lastUpdated: 2000,
          })
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.stats?.issueCount).toBe(2);
      expect(result.current.lastUpdated).toBe(1000);
    });

    it("skips a count push older than the last applied result", async () => {
      const project = { id: "p", path: "/repo/older" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 4,
        prCount: 2,
        loading: false,
        stale: false,
        lastUpdated: 5000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoCountsUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(4);
      });

      await act(async () => {
        pushHandler?.(
          countsPayload(project.path, {
            commitCount: 5,
            issueCount: 1,
            prCount: 1,
            loading: false,
            stale: false,
            lastUpdated: 1000,
          })
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.stats?.issueCount).toBe(4);
      expect(result.current.lastUpdated).toBe(5000);
    });
  });

  describe("onRepoStatsAndPageUpdated push", () => {
    beforeEach(() => {
      resetForgeResourceCache();
    });

    function makePushPayload(
      projectPath: string,
      stats: ForgeRepositoryStats,
      fetchedAt: number = Date.now()
    ) {
      return {
        providerId: PROVIDER_ID,
        projectPath,
        stats,
        issues: { items: [], endCursor: null, hasNextPage: false, totalCount: 0 },
        prs: { items: [], endCursor: null, hasNextPage: false, totalCount: 0 },
        fetchedAt,
      };
    }

    it("applies pushed stats to toolbar counts immediately without waiting for the next poll", async () => {
      const project = { id: "p", path: "/repo/push" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      // First poll lands a baseline so `lastUpdatedRef` is seeded.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 0,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.prCount).toBe(1);
      });

      // Push a fresher payload — count drops to 0 (e.g. PR was merged).
      const pushedStats: ForgeRepositoryStats = {
        commitCount: 6,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, pushedStats, 2000));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.stats?.prCount).toBe(0);
        expect(result.current.stats?.commitCount).toBe(6);
        expect(result.current.lastUpdated).toBe(2000);
      });
    });

    it("does not seed over an optimistically-patched (stale) cache entry, even with a newer fetchedAt", async () => {
      // `fetchedAt` is stamped when the push is BUILT, not when its pages left
      // the forge — so a stats query already in flight when a self-assign lands
      // broadcasts pre-assignment rows under a newer timestamp. Seeding that
      // would drop the optimistic assignee and clear the `stale` mark that
      // forces the next dropdown open to revalidate fresh (#11087).
      const project = { id: "p", path: "/repo/optimistic" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 1,
        issueCount: 1,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const patchedIssue: Issue = {
        number: 7,
        title: "Patched",
        body: "",
        state: "open",
        rawState: "open",
        url: "u",
        assignees: [{ login: "ada", avatarUrl: undefined, rawData: null }],
        labels: [],
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      };
      setCache(issuesKey, {
        items: [patchedIssue],
        nextCursor: null,
        hasMore: false,
        timestamp: 1,
        stale: true,
      });

      renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(getCurrentMock).toHaveBeenCalled();
      });

      const pushedStats: ForgeRepositoryStats = {
        commitCount: 2,
        issueCount: 1,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      };
      await act(async () => {
        // A far-newer fetchedAt carrying the pre-assignment page (no assignees).
        pushHandler?.(makePushPayload(project.path, pushedStats, Date.now() + 10_000));
        await Promise.resolve();
        await Promise.resolve();
      });

      const cached = getCache(issuesKey);
      expect(cached?.stale).toBe(true);
      expect(cached?.items).toHaveLength(1);
      expect(cached?.items[0]).toMatchObject({ number: 7 });
    });

    it("still seeds a non-stale entry when the push is newer", async () => {
      const project = { id: "p", path: "/repo/seedable" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 1,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const oldRow: Issue = {
        number: 7,
        title: "Old",
        body: "",
        state: "open",
        rawState: "open",
        url: "u",
        assignees: [],
        labels: [],
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      };
      setCache(issuesKey, {
        items: [oldRow],
        nextCursor: null,
        hasMore: false,
        timestamp: 1,
      });

      renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(getCurrentMock).toHaveBeenCalled();
      });

      const pushedStats: ForgeRepositoryStats = {
        commitCount: 2,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, pushedStats, Date.now() + 10_000));
        await Promise.resolve();
        await Promise.resolve();
      });

      // The push carries an empty page — a non-stale entry is replaced by it.
      expect(getCache(issuesKey)?.items).toEqual([]);
    });

    it("ignores a push payload whose fetchedAt is older than the last applied result", async () => {
      const project = { id: "p", path: "/repo/stale" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 10,
        issueCount: 3,
        prCount: 4,
        loading: false,
        stale: false,
        lastUpdated: 5000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.prCount).toBe(4);
        expect(result.current.lastUpdated).toBe(5000);
      });

      // Older push must be ignored.
      const olderStats: ForgeRepositoryStats = {
        commitCount: 1,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, olderStats, 1000));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.stats?.prCount).toBe(4);
      expect(result.current.stats?.commitCount).toBe(10);
      expect(result.current.lastUpdated).toBe(5000);
    });

    it("preserves last known counts when a stale push payload arrives with 0 counts", async () => {
      const project = { id: "p", path: "/repo/preserve" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      // Fresh poll establishes a known good count of 2 PRs.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 7,
        issueCount: 1,
        prCount: 2,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.prCount).toBe(2);
      });

      // A fresher push lands but it's marked stale with 0 counts — should
      // preserve the last good prCount=2 instead of flashing 0.
      const stalePush: ForgeRepositoryStats = {
        commitCount: 7,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: true,
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, stalePush, 2000));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.isStale).toBe(true);
        // Preserved counts shown despite the 0 in the payload.
        expect(result.current.stats?.prCount).toBe(2);
        expect(result.current.stats?.issueCount).toBe(1);
      });
    });

    it("preserves last known counts when a stale push payload arrives with null counts", async () => {
      const project = { id: "p", path: "/repo/preserve-null" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      // Fresh poll establishes known good counts: 3 issues, 2 PRs.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 7,
        issueCount: 3,
        prCount: 2,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(3);
        expect(result.current.stats?.prCount).toBe(2);
      });

      // A failed poll surfaces null counts with an error — preserve the last
      // good counts instead of flashing a `—` dash in the toolbar badge.
      const failedPush: ForgeRepositoryStats = {
        commitCount: 7,
        issueCount: null,
        prCount: null,
        loading: false,
        stale: true,
        error: "rate limited",
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, failedPush, 2000));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.isStale).toBe(true);
        // Preserved counts shown despite the nulls in the payload.
        expect(result.current.stats?.issueCount).toBe(3);
        expect(result.current.stats?.prCount).toBe(2);
      });
    });

    it("preserves a confirmed 0 across a failed poll instead of flashing a dash", async () => {
      const project = { id: "p", path: "/repo/preserve-zero" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      // Fresh poll confirms the repo genuinely has 0 open issues and 0 PRs.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 7,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(0);
        expect(result.current.stats?.prCount).toBe(0);
      });

      // A failed poll surfaces null counts — the confirmed 0 must be preserved,
      // not replaced with a `—` dash.
      const failedPush: ForgeRepositoryStats = {
        commitCount: 7,
        issueCount: null,
        prCount: null,
        loading: false,
        stale: true,
        error: "timeout",
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, failedPush, 2000));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.isStale).toBe(true);
        expect(result.current.stats?.issueCount).toBe(0);
        expect(result.current.stats?.prCount).toBe(0);
      });
    });

    it("shows a genuine 0 from a fresh fetch instead of a preserved count", async () => {
      const project = { id: "p", path: "/repo/confirmed-zero" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      // Fresh poll establishes known good counts: 3 issues, 2 PRs.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 7,
        issueCount: 3,
        prCount: 2,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(3);
        expect(result.current.stats?.prCount).toBe(2);
      });

      // A fresh (non-stale) fetch confirms the repo now has 0 open issues/PRs —
      // this is real data and must show 0, not the previously preserved counts.
      const freshZero: ForgeRepositoryStats = {
        commitCount: 7,
        issueCount: 0,
        prCount: 0,
        loading: false,
        stale: false,
        lastUpdated: 2000,
      };
      await act(async () => {
        pushHandler?.(makePushPayload(project.path, freshZero, 2000));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(0);
        expect(result.current.stats?.prCount).toBe(0);
      });
    });

    it("ignores a push payload whose projectPath differs from the active project", async () => {
      const project = { id: "p", path: "/repo/active" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 1,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      let pushHandler: ((payload: unknown) => void) | undefined;
      onRepoStatsAndPageUpdatedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb;
        return () => {};
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.prCount).toBe(1);
      });

      const otherStats: ForgeRepositoryStats = {
        commitCount: 99,
        issueCount: 99,
        prCount: 99,
        loading: false,
        stale: false,
        lastUpdated: 9999,
      };
      await act(async () => {
        pushHandler?.(makePushPayload("/repo/other", otherStats, 9999));
        await Promise.resolve();
        await Promise.resolve();
      });

      // Must not be contaminated by the cross-project push.
      expect(result.current.stats?.prCount).toBe(1);
      expect(result.current.stats?.commitCount).toBe(5);
    });
  });

  describe("disk-cache hydration on mount", () => {
    beforeEach(() => {
      resetForgeResourceCache();
    });

    function makeIssue(n: number): Issue {
      return {
        number: n,
        title: `Issue #${n}`,
        body: "",
        url: `https://forge.test/repo/issues/${n}`,
        state: "open",
        rawState: "OPEN",
        author: { login: "user", avatarUrl: "", rawData: null },
        assignees: [],
        labels: [],
        commentCount: 0,
        createdAt: 0,
        updatedAt: 0,
        rawData: null,
      };
    }

    function makePR(n: number): PR {
      return {
        ...makeIssue(n),
        isDraft: false,
        merged: false,
        baseRef: "main",
        headRef: `pr-${n}`,
      } as unknown as PR;
    }

    it("seeds the renderer cache from the disk-persisted first page on cold start", async () => {
      const project = { id: "p", path: "/repo/disk" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      // Stats fetch never resolves so the only cache-write path under test is
      // the disk hydration effect.
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));

      const issueItems = [makeIssue(1), makeIssue(2)];
      const prItems = [makePR(3)];
      const lastUpdated = Date.now() - 5_000;
      getFirstPageCacheMock.mockResolvedValueOnce({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated,
        issues: { items: issueItems, endCursor: "issue-cursor", hasNextPage: true },
        prs: { items: prItems, endCursor: null, hasNextPage: false },
      });

      renderHook(() => useRepositoryStats());

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const prsKey = buildCacheKey(project.path, "pr", "open", "created");

      await waitFor(() => {
        expect(getCache(issuesKey)?.items).toEqual(issueItems);
      });
      expect(getCache(issuesKey)?.nextCursor).toBe("issue-cursor");
      expect(getCache(issuesKey)?.hasMore).toBe(true);
      expect(getCache(issuesKey)?.timestamp).toBe(lastUpdated);
      expect(getCache(prsKey)?.items).toEqual(prItems);
      expect(getCache(prsKey)?.timestamp).toBe(lastUpdated);
    });

    it("does not overwrite a fresher renderer cache entry with stale disk data", async () => {
      const project = { id: "p", path: "/repo/fresh" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const freshTimestamp = Date.now();
      const fresherIssue = makeIssue(99);
      // Pre-seed an in-memory entry that's NEWER than the disk entry — this
      // simulates the broadcast push from the first poll landing before the
      // async disk read resolves.
      setCache(issuesKey, {
        items: [fresherIssue],
        nextCursor: null,
        hasMore: false,
        timestamp: freshTimestamp,
      });

      getFirstPageCacheMock.mockResolvedValueOnce({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated: freshTimestamp - 60_000,
        issues: {
          items: [makeIssue(1)],
          endCursor: null,
          hasNextPage: false,
        },
        prs: { items: [], endCursor: null, hasNextPage: false },
      });

      renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getFirstPageCacheMock).toHaveBeenCalled();
      });
      // Microtask flush so the disk-cache .then() chain settles before we
      // assert the cache wasn't overwritten.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getCache(issuesKey)?.items).toEqual([fresherIssue]);
      expect(getCache(issuesKey)?.timestamp).toBe(freshTimestamp);
    });

    it("is a no-op when the disk cache returns null (first-ever launch)", async () => {
      const project = { id: "p", path: "/repo/empty" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));
      getFirstPageCacheMock.mockResolvedValueOnce(null);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getFirstPageCacheMock).toHaveBeenCalled();
      });

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const prsKey = buildCacheKey(project.path, "pr", "open", "created");
      expect(getCache(issuesKey)).toBeUndefined();
      expect(getCache(prsKey)).toBeUndefined();
      // Hook stays alive without throwing.
      expect(result.current.error).toBeNull();
    });

    it("ignores a disk entry whose projectPath differs from the active project", async () => {
      const project = { id: "p", path: "/repo/active" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));

      // Disk entry's projectPath doesn't match active project — the cache is
      // shared per-window across projects, so the path guard is the only
      // thing keeping a stale neighbouring repo's data out of the active view.
      getFirstPageCacheMock.mockResolvedValueOnce({
        projectPath: "/repo/other",
        lastUpdated: Date.now(),
        issues: { items: [makeIssue(7)], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
      });

      renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getFirstPageCacheMock).toHaveBeenCalled();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      expect(getCache(issuesKey)).toBeUndefined();
    });

    it("seeds toolbar stats from cached bootstrap counts on cold start", async () => {
      const project = { id: "p", path: "/repo/bootstrap-stats" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      // Network poll never resolves — only the hydration effect writes stats.
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));

      const lastUpdated = Date.now() - 5_000;
      getFirstPageCacheMock.mockResolvedValueOnce({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated,
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        stats: { commitCount: 250, issueCount: 12, prCount: 7, lastUpdated },
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(12);
        expect(result.current.stats?.prCount).toBe(7);
        expect(result.current.isStale).toBe(true);
        expect(result.current.stats?.stale).toBe(true);
        expect(result.current.lastUpdated).toBe(lastUpdated);
      });
      // The host now blends the local-git count into the bootstrap payload. This
      // used to be hardcoded to 0, so the commit pill shifted on every cold
      // start even while the issue/PR pills hydrated cleanly (issue #11078).
      expect(result.current.stats?.commitCount).toBe(250);
    });

    it("does not overwrite fresher network stats with bootstrap cache", async () => {
      const project = { id: "p", path: "/repo/race" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});

      const networkLastUpdated = Date.now();
      // Network poll resolves BEFORE the disk hydration effect — simulates
      // ultra-fast network beating the async IPC cache read.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 42,
        issueCount: 99,
        prCount: 88,
        loading: false,
        stale: false,
        lastUpdated: networkLastUpdated,
      });

      const cachedLastUpdated = networkLastUpdated - 60_000;
      getFirstPageCacheMock.mockResolvedValueOnce({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated: cachedLastUpdated,
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        stats: { issueCount: 1, prCount: 2, lastUpdated: cachedLastUpdated },
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(99);
      });

      // Flush so the hydration effect settles.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Network data must not be overwritten by older cache data.
      expect(result.current.stats?.issueCount).toBe(99);
      expect(result.current.stats?.prCount).toBe(88);
      expect(result.current.stats?.commitCount).toBe(42);
      expect(result.current.isStale).toBe(false);
      expect(result.current.lastUpdated).toBe(networkLastUpdated);
    });

    it("does not seed items cache from a stats-only payload", async () => {
      const project = { id: "p", path: "/repo/stats-only" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));

      const lastUpdated = Date.now() - 5_000;
      // Stats-only: empty items arrays + valid stats (simulates first-page
      // cache expired but stats still within 60-min bootstrap TTL).
      getFirstPageCacheMock.mockResolvedValueOnce({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated,
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        stats: { issueCount: 5, prCount: 3, lastUpdated },
      });

      renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getFirstPageCacheMock).toHaveBeenCalled();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const issuesKey = buildCacheKey(project.path, "issue", "open", "created");
      const prsKey = buildCacheKey(project.path, "pr", "open", "created");
      // Items cache must NOT be seeded from empty arrays.
      expect(getCache(issuesKey)).toBeUndefined();
      expect(getCache(prsKey)).toBeUndefined();
    });

    it("does not apply bootstrap stats from a stale project after project switch", async () => {
      let currentProject = { id: "p", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);

      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      // Network poll for project A stays pending.
      getRepoStatsMock.mockImplementation(() => new Promise(() => {}));

      // Defer the hydration IPC response so we can switch projects mid-flight.
      const deferred = createDeferred<{
        providerId: string;
        projectPath: string;
        lastUpdated: number;
        issues: { items: Issue[]; endCursor: null; hasNextPage: false };
        prs: { items: PR[]; endCursor: null; hasNextPage: false };
        stats: { issueCount: number; prCount: number; lastUpdated: number };
      }>();
      getFirstPageCacheMock.mockReturnValueOnce(deferred.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getFirstPageCacheMock).toHaveBeenCalled();
      });

      // Switch to project B while hydration is in-flight. The onSwitch
      // handler resets state to null and queues a fetch for B (blocked by
      // inFlightRef since A's fetch is still pending).
      currentProject = { id: "p", path: "/repo/b" };
      act(() => {
        switchHandler?.();
      });

      // State was reset by the switch handler.
      expect(result.current.stats).toBeNull();

      await act(async () => {
        // Resolve hydration with project A's cached data. The re-verify
        // check inside the effect must detect the path mismatch against
        // the current project (B) and bail.
        deferred.resolve({
          providerId: PROVIDER_ID,
          projectPath: "/repo/a",
          lastUpdated: 1000,
          issues: { items: [], endCursor: null, hasNextPage: false },
          prs: { items: [], endCursor: null, hasNextPage: false },
          stats: { issueCount: 999, prCount: 888, lastUpdated: 1000 },
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Must still show null — the re-verify prevented A's stale cache
      // from being applied after the project switch.
      expect(result.current.stats).toBeNull();
    });

    it("does not clear an existing error when bootstrap hydration resolves", async () => {
      const project = { id: "p", path: "/repo/err-then-cache" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});

      // Network fetch resolves first with an error and no lastUpdated.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: null,
        prCount: null,
        loading: false,
        error: "Network timeout",
        // No lastUpdated field — simulates error payload from main process.
      });

      const cacheLastUpdated = Date.now() - 5_000;
      // Hydration resolves after the error with valid cached stats.
      getFirstPageCacheMock.mockResolvedValue({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated: cacheLastUpdated,
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        stats: { issueCount: 5, prCount: 3, lastUpdated: cacheLastUpdated },
      });

      const { result } = renderHook(() => useRepositoryStats());

      // Network fetch lands first, setting the error.
      await waitFor(() => {
        expect(result.current.error).toBe("Network timeout");
      });

      // Flush so hydration effect settles.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Error must persist — bootstrap MUST NOT clear it.
      expect(result.current.error).toBe("Network timeout");
      // Bootstrap stats (5/3) must NOT have been applied.
      expect(result.current.stats?.issueCount).toBeNull();
      expect(result.current.stats?.prCount).toBeNull();
    });

    it("does not clear a thrown-fetch error or its failure run when bootstrap hydration resolves", async () => {
      // Same guarantee as above but for the catch path: a rejected fetch must
      // count as an applied result, otherwise hydration lands afterwards,
      // silently clears the error, and resets the errorSeverity failure run.
      const project = { id: "p", path: "/repo/throw-then-cache" };
      getCurrentMock.mockResolvedValue(project);
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockRejectedValue(new Error("IPC rate limited"));

      const cacheLastUpdated = Date.now() - 5_000;
      const hydration = createDeferred<unknown>();
      getFirstPageCacheMock.mockImplementationOnce(() => hydration.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.error).not.toBeNull();
        expect(result.current.errorSeverity).toBe("persistent");
      });

      hydration.resolve({
        providerId: PROVIDER_ID,
        projectPath: project.path,
        lastUpdated: cacheLastUpdated,
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        stats: { issueCount: 5, prCount: 3, lastUpdated: cacheLastUpdated },
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.error).not.toBeNull();
      expect(result.current.errorSeverity).toBe("persistent");
      expect(result.current.stats?.issueCount).toBeUndefined();
    });
  });

  describe("freshnessLevel", () => {
    // Real timers throughout — `waitFor` relies on microtasks + setTimeout to
    // poll, which `vi.useFakeTimers` would deadlock. Test ages are anchored to
    // `Date.now()` at the start of each test instead, and the freshness
    // computation reads `Date.now()` directly at render time.
    it("returns 'fresh' when lastUpdated is within 90s", async () => {
      const now = Date.now();
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: now - 30_000,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.commitCount).toBe(5);
        expect(result.current.freshnessLevel).toBe("fresh");
      });
    });

    it("returns 'aging' when lastUpdated is between 90s and 5min", async () => {
      const now = Date.now();
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: now - 120_000,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.lastUpdated).toBe(now - 120_000);
        expect(result.current.freshnessLevel).toBe("aging");
      });
    });

    it("returns 'stale-disk' when stale=true and no ghError", async () => {
      const now = Date.now();
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: true,
        lastUpdated: now - 10_000,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.isStale).toBe(true);
        expect(result.current.freshnessLevel).toBe("stale-disk");
      });
    });

    it("returns 'errored' when stale=true with a ghError string", async () => {
      const now = Date.now();
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: true,
        lastUpdated: now - 10_000,
        error: "Network unreachable",
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.isStale).toBe(true);
        expect(result.current.error).toBe("Network unreachable");
        expect(result.current.freshnessLevel).toBe("errored");
      });
    });

    it("returns 'errored' when fetchStats throws and no stats are applied", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockRejectedValue(new Error("kaboom"));

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.error).not.toBeNull();
        expect(result.current.stats).toBeNull();
        expect(result.current.freshnessLevel).toBe("errored");
      });
    });

    it("returns 'errored' when IPC returned ghError with stale=false and no lastUpdated", async () => {
      // Reproduces the IPC handler path where the renderer-side stats payload
      // carries `ghError` (no token / first launch / network blip) but the
      // service has nothing to flag stale because there's no disk fallback.
      // Without the `error && lastUpdated == null` guard in the memo, this
      // would silently resolve to "fresh" and hide the failure entirely.
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: null,
        prCount: null,
        loading: false,
        stale: false,
        error: "Network timeout",
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.error).toBe("Network timeout");
        expect(result.current.lastUpdated).toBeNull();
        expect(result.current.freshnessLevel).toBe("errored");
      });
    });

    it("clears errored freshness on project switch before the new project's first poll resolves", async () => {
      // Without the error reset in the onSwitch handler, the freshness memo
      // would still see the previous project's `error` and report "errored"
      // for the new project's empty pill until its first fetch returned.
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      // Project A returns a ghError on its single fetch — establishes errored.
      getRepoStatsMock.mockResolvedValueOnce({
        commitCount: 0,
        issueCount: null,
        prCount: null,
        loading: false,
        stale: false,
        error: "Network timeout on project A",
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.freshnessLevel).toBe("errored");
        expect(result.current.error).toBe("Network timeout on project A");
      });

      // Project B's fetch is held pending so we observe the post-switch
      // pre-fetch state — error must already be cleared.
      currentProject = { id: "b", path: "/repo/b" };
      const slowB = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockImplementationOnce(() => slowB.promise);

      act(() => {
        switchHandler?.();
      });

      await waitFor(() => {
        expect(result.current.error).toBeNull();
        expect(result.current.stats).toBeNull();
        expect(result.current.freshnessLevel).toBe("fresh");
      });
    });
  });

  describe("errorSeverity", () => {
    function freshStats(overrides: Partial<ForgeRepositoryStats>): ForgeRepositoryStats {
      return {
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: Date.now(),
        ...overrides,
      };
    }

    async function mountWithBaseline() {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValueOnce(freshStats({}));
      const rendered = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(rendered.result.current.stats?.commitCount).toBe(5);
        expect(rendered.result.current.errorSeverity).toBeNull();
      });
      return rendered;
    }

    it("reports a single failure after a fresh baseline as transient and keeps the counts", async () => {
      const { result } = await mountWithBaseline();

      getRepoStatsMock.mockRejectedValueOnce(new Error("Transient 502"));
      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.error).not.toBeNull();
      expect(result.current.errorSeverity).toBe("transient");
      // The baseline data must survive the blip — this is what lets the UI
      // stay quiet instead of alarming over counts that are still visible.
      expect(result.current.stats?.commitCount).toBe(5);
    });

    it("escalates to persistent after three consecutive failed polls", async () => {
      const { result } = await mountWithBaseline();
      getRepoStatsMock.mockRejectedValue(new Error("kaboom"));

      for (const expected of ["transient", "transient", "persistent"]) {
        await act(async () => {
          await result.current.refresh();
        });
        expect(result.current.errorSeverity).toBe(expected);
      }
    });

    it("counts backend stale+error disk-fallback payloads toward the failure run", async () => {
      // The rate-limited GitHub path serves valid disk counts alongside an
      // error string — applied via applyStatsResult rather than the catch
      // block. Those must accrue severity the same way thrown fetches do.
      const { result } = await mountWithBaseline();
      getRepoStatsMock.mockResolvedValue(
        freshStats({ stale: true, error: "GitHub rate limit exceeded" })
      );

      for (const expected of ["transient", "transient", "persistent"]) {
        await act(async () => {
          await result.current.refresh();
        });
        expect(result.current.errorSeverity).toBe(expected);
      }
      expect(result.current.stats?.issueCount).toBe(2);
    });

    it("is persistent immediately when a failure leaves no baseline data", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockRejectedValue(new Error("cold-start failure"));

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.error).not.toBeNull();
        expect(result.current.lastUpdated).toBeNull();
        expect(result.current.errorSeverity).toBe("persistent");
      });
    });

    it("resets the failure run on a successful poll", async () => {
      const { result } = await mountWithBaseline();

      getRepoStatsMock
        .mockRejectedValueOnce(new Error("fail 1"))
        .mockRejectedValueOnce(new Error("fail 2"))
        .mockResolvedValueOnce(freshStats({ commitCount: 6 }))
        .mockRejectedValueOnce(new Error("fail after recovery"));

      for (let i = 0; i < 2; i += 1) {
        await act(async () => {
          await result.current.refresh();
        });
      }
      expect(result.current.errorSeverity).toBe("transient");

      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.errorSeverity).toBeNull();

      // A fresh failure after recovery starts a new run — two prior failures
      // must not carry over and tip this straight into persistent.
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.errorSeverity).toBe("transient");
    });

    it("escalates a sparse failure run to persistent by age", async () => {
      const realNow = Date.now.bind(Date);
      let offset = 0;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
      try {
        const { result } = await mountWithBaseline();
        getRepoStatsMock.mockRejectedValue(new Error("kaboom"));

        await act(async () => {
          await result.current.refresh();
        });
        expect(result.current.errorSeverity).toBe("transient");

        // Only the second failure of the run, but the run itself is now older
        // than PERSISTENT_ERROR_MS — e.g. a rate-limit block parked the poll
        // schedule and the resume attempt after the wait also failed.
        offset = PERSISTENT_ERROR_MS + 1_000;
        await act(async () => {
          await result.current.refresh();
        });
        expect(result.current.errorSeverity).toBe("persistent");
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("resets the failure run on project switch", async () => {
      let currentProject = { id: "a", path: "/repo/a" };
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((cb: () => void) => {
        switchHandler = cb;
        return () => {};
      });

      getRepoStatsMock.mockResolvedValueOnce(freshStats({}));
      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(5));

      getRepoStatsMock
        .mockRejectedValueOnce(new Error("fail 1"))
        .mockRejectedValueOnce(new Error("fail 2"))
        .mockRejectedValueOnce(new Error("fail 3"));
      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          await result.current.refresh();
        });
      }
      expect(result.current.errorSeverity).toBe("persistent");

      // Switch to project B: baseline success, then a single failure. If the
      // run carried across the switch this would read persistent.
      currentProject = { id: "b", path: "/repo/b" };
      getRepoStatsMock
        .mockResolvedValueOnce(freshStats({ commitCount: 12 }))
        .mockRejectedValueOnce(new Error("first failure on B"));
      act(() => {
        switchHandler?.();
      });
      await waitFor(() => expect(result.current.stats?.commitCount).toBe(12));

      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.errorSeverity).toBe("transient");
    });

    it("retries a first failure quickly and backs off toward the ceiling", async () => {
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
        onSwitchMock.mockReturnValue(() => {});
        getRepoStatsMock.mockRejectedValue(new Error("kaboom"));

        const pollDelays = () =>
          setTimeoutSpy.mock.calls
            .map((call) => call[1])
            .filter((delay): delay is number => typeof delay === "number" && delay >= 10_000);

        const { result } = renderHook(() => useRepositoryStats());
        await waitFor(() => expect(result.current.error).not.toBeNull());
        await waitFor(() => expect(pollDelays()).toEqual([30_000]));

        // Each further consecutive failure doubles the retry delay, capped at
        // the 2-minute ceiling.
        await act(async () => {
          await result.current.refresh();
        });
        await act(async () => {
          await result.current.refresh();
        });
        await act(async () => {
          await result.current.refresh();
        });
        await waitFor(() => expect(pollDelays()).toEqual([30_000, 60_000, 120_000, 120_000]));
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });
  });

  describe("rate limits", () => {
    it("surfaces rateLimitResetAt and rateLimitKind from the stats payload", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      const resetAt = Date.now() + 60_000;
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: 0,
        prCount: 0,
        loading: false,
        error: "GitHub rate limit exceeded. Resets in 1m.",
        rateLimitResetAt: resetAt,
        rateLimitKind: "primary",
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.rateLimitResetAt).toBe(resetAt);
        expect(result.current.rateLimitKind).toBe("primary");
      });
    });

    it("applies rate-limit state pushed via onRateLimitChanged and clears on unblock", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      let pushHandler: ((p: unknown) => void) | undefined;
      onRateLimitChangedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb as typeof pushHandler;
        return () => {};
      });
      getRepoStatsMock.mockResolvedValue({
        commitCount: 0,
        issueCount: 0,
        prCount: 0,
        loading: false,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.rateLimitResetAt).toBeNull();
      });

      const resetAt = Date.now() + 30_000;
      act(() => {
        pushHandler?.({
          providerId: PROVIDER_ID,
          state: { limit: 5000, remaining: 0, resetAt, secondaryThrottled: true },
        });
      });

      await waitFor(() => {
        expect(result.current.rateLimitResetAt).toBe(resetAt);
        expect(result.current.rateLimitKind).toBe("secondary");
      });

      act(() => {
        pushHandler?.({
          providerId: PROVIDER_ID,
          state: { limit: 5000, remaining: 4000, resetAt: null },
        });
      });

      await waitFor(() => {
        expect(result.current.rateLimitResetAt).toBeNull();
        expect(result.current.rateLimitKind).toBeNull();
      });
    });
  });

  describe("wake-coordinator subscription", () => {
    it("does not refresh for a wakeEpoch that was already current at mount", async () => {
      // Simulate a prior wake landing before this consumer mounts.
      useSystemWakeStore.setState({
        wakeEpoch: 3,
        lastSleepDuration: 0,
        isWakeRevalidating: false,
      });

      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 1,
        issueCount: 1,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Only the mount fetch ran — the previous wake should not retroactively
      // trigger this consumer.
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    it("refreshes once per increment when wakeEpoch bumps multiple times", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 1,
        issueCount: 1,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });

      renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        useSystemWakeStore.setState((s) => ({ wakeEpoch: s.wakeEpoch + 1 }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      });

      await act(async () => {
        useSystemWakeStore.setState((s) => ({ wakeEpoch: s.wakeEpoch + 1 }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(3);
      });
    });
  });

  describe("local git signal refresh (#11151)", () => {
    const stats: ForgeRepositoryStats = {
      commitCount: 1,
      issueCount: 1,
      prCount: 1,
      loading: false,
      stale: false,
      lastUpdated: 1000,
    };

    it("triggers a recheck when the main worktree's ahead-count moves", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      setMainWorktreeCounts({ ahead: 0, behind: 0 });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      act(() => setMainWorktreeCounts({ ahead: 1, behind: 0 }));
      rerender();

      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
      // Plain (unforced) refresh — the cheap conditional-REST path, not the
      // forced GraphQL page query reserved for explicit user refreshes.
      const lastCall = getRepoStatsMock.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe("/repo");
      expect(lastCall?.[1]).not.toBe(true);
    });

    it("triggers a recheck when the behind-count increases", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      setMainWorktreeCounts({ ahead: 0, behind: 1 });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      act(() => setMainWorktreeCounts({ ahead: 0, behind: 2 }));
      rerender();

      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
      // Plain (unforced) refresh — the cheap conditional-REST path, not the
      // forced GraphQL page query reserved for explicit user refreshes.
      const lastCall = getRepoStatsMock.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe("/repo");
      expect(lastCall?.[1]).not.toBe(true);
    });

    it("re-baselines a behind-count decrease without refreshing, then fires on the next increase", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      setMainWorktreeCounts({ ahead: 0, behind: 3 });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // Decrease 3 -> 2 is a local catch-up, not new remote content: no recheck.
      act(() => setMainWorktreeCounts({ ahead: 0, behind: 2 }));
      rerender();
      await wait(1300);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);

      // Increase 2 -> 3 fires — proving the decrease moved the baseline to 2.
      act(() => setMainWorktreeCounts({ ahead: 0, behind: 3 }));
      rerender();
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
      // Plain (unforced) refresh — the cheap conditional-REST path, not the
      // forced GraphQL page query reserved for explicit user refreshes.
      const lastCall = getRepoStatsMock.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe("/repo");
      expect(lastCall?.[1]).not.toBe(true);
    });

    it("coalesces a burst of signal changes into a single forced recheck", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      setMainWorktreeCounts({ ahead: 0, behind: 0 });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // A rebase burst: several ahead/behind moves inside the debounce window.
      act(() => setMainWorktreeCounts({ ahead: 1, behind: 0 }));
      rerender();
      act(() => setMainWorktreeCounts({ ahead: 2, behind: 1 }));
      rerender();
      act(() => setMainWorktreeCounts({ ahead: 3, behind: 2 }));
      rerender();

      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
      // No second flush arrives after the window — the burst collapsed to one.
      await wait(1300);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
    });

    it("suppresses the forced recheck while the rate limit is parked", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      let pushHandler: ((p: unknown) => void) | undefined;
      onRateLimitChangedMock.mockImplementation((cb: (p: unknown) => void) => {
        pushHandler = cb as typeof pushHandler;
        return () => {};
      });
      setMainWorktreeCounts({ ahead: 0, behind: 0 });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // Park the poller against a future reset (the abuse/limit band).
      act(() => {
        pushHandler?.({
          providerId: PROVIDER_ID,
          state: { limit: 5000, remaining: 0, resetAt: Date.now() + 60_000 },
        });
      });

      // A real signal arrives while parked — it must not bypass the backoff.
      act(() => setMainWorktreeCounts({ ahead: 1, behind: 0 }));
      rerender();
      await wait(1300);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    it("re-baselines on a project switch instead of reading the new counts as movement", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      setMainWorktreeCounts({ ahead: 5, behind: 0, id: "/repo" });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // Project switch: the store swaps to a different main worktree (new id)
      // whose counts differ. The identity change must reset the baseline, not
      // fire a recheck off the incoming project's numbers.
      act(() => setMainWorktreeCounts({ ahead: 9, behind: 4, id: "/repo2" }));
      rerender();
      await wait(1300);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    it("re-baselines when the project id flips before the worktree store swaps", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue(stats);
      setMainWorktreeCounts({ ahead: 5, behind: 0, id: "/repo" });

      const { rerender } = renderHook(() => useRepositoryStats());
      await waitFor(() => expect(getRepoStatsMock).toHaveBeenCalledTimes(1));

      // The project id flips while the store still exposes the outgoing
      // project's worktree (same id) with different counts — the switch-first,
      // store-later ordering. The composite scope key changes on the project id
      // alone, so the ahead 5->9 jump re-baselines instead of firing. (Without
      // the project id in the scope key, the unchanged worktree id would let it
      // read as local movement.)
      act(() => {
        currentProjectRef.current = { id: "project-b" };
        setMainWorktreeCounts({ ahead: 9, behind: 0, id: "/repo" });
      });
      rerender();
      // Let any immediate project-switch refetch settle, then confirm the
      // debounce window produces no signal-driven recheck.
      await wait(100);
      const afterSwitch = getRepoStatsMock.mock.calls.length;
      await wait(1300);
      expect(getRepoStatsMock.mock.calls.length).toBe(afterSwitch);
    });
  });

  describe("loading vs isValidating split", () => {
    it("keeps loading true only for the cold first fetch", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});

      const firstFetch = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockImplementationOnce(() => firstFetch.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.loading).toBe(true);
        expect(result.current.isValidating).toBe(true);
      });

      await act(async () => {
        firstFetch.resolve({
          commitCount: 1,
          issueCount: 2,
          prCount: 3,
          loading: false,
          stale: false,
          lastUpdated: 1000,
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.isValidating).toBe(false);
        expect(result.current.stats?.commitCount).toBe(1);
      });
    });

    it("flips isValidating without flipping loading on a background refetch", async () => {
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo/a" });
      onSwitchMock.mockReturnValue(() => {});

      const stats: ForgeRepositoryStats = {
        commitCount: 5,
        issueCount: 2,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      };

      const slow = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockResolvedValueOnce(stats).mockImplementationOnce(() => slow.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.commitCount).toBe(5);
        expect(result.current.loading).toBe(false);
        expect(result.current.isValidating).toBe(false);
      });

      // Trigger a background revalidate via the wake coordinator. The visible
      // counts must stay on screen — `loading` must remain false — while
      // `isValidating` flips true.
      await act(async () => {
        useSystemWakeStore.setState((s) => ({ wakeEpoch: s.wakeEpoch + 1 }));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.isValidating).toBe(true);
      });
      expect(result.current.loading).toBe(false);
      expect(result.current.stats?.commitCount).toBe(5);

      await act(async () => {
        slow.resolve({
          commitCount: 6,
          issueCount: 2,
          prCount: 1,
          loading: false,
          stale: false,
          lastUpdated: 2000,
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.isValidating).toBe(false);
        expect(result.current.stats?.commitCount).toBe(6);
      });
    });
  });

  describe("worker instance role (#10123)", () => {
    beforeEach(() => {
      window.__DAINTREE_INSTANCE_ROLE__ = { role: "worker" };
      getCurrentMock.mockResolvedValue({ id: "p", path: "/repo" });
      onSwitchMock.mockReturnValue(() => {});
      getRepoStatsMock.mockResolvedValue({
        commitCount: 1,
        issueCount: 1,
        prCount: 1,
        loading: false,
        stale: false,
        lastUpdated: 1000,
      });
    });

    afterEach(() => {
      delete window.__DAINTREE_INSTANCE_ROLE__;
    });

    it("performs no automatic fetch on mount", async () => {
      renderHook(() => useRepositoryStats());

      await act(async () => {
        await Promise.resolve();
      });

      expect(getRepoStatsMock).not.toHaveBeenCalled();
    });

    it("suppresses the wake-epoch refetch", async () => {
      renderHook(() => useRepositoryStats());

      await act(async () => {
        useSystemWakeStore.setState((s) => ({ wakeEpoch: s.wakeEpoch + 1 }));
        await Promise.resolve();
      });

      expect(getRepoStatsMock).not.toHaveBeenCalled();
    });

    it("suppresses the rate-limit-cleared auto-refresh", async () => {
      let rateLimitCb: ((payload: unknown) => void) | undefined;
      onRateLimitChangedMock.mockImplementation((cb) => {
        rateLimitCb = cb;
        return () => {};
      });

      renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(rateLimitCb).toBeDefined();
      });

      await act(async () => {
        rateLimitCb?.({
          providerId: PROVIDER_ID,
          state: { limit: 5000, remaining: 4000, resetAt: null },
        });
        await Promise.resolve();
      });

      expect(getRepoStatsMock).not.toHaveBeenCalled();
    });

    it("keeps explicit refresh() functional without resuming polling", async () => {
      const { result } = renderHook(() => useRepositoryStats());

      await act(async () => {
        await result.current.refresh({ force: true });
      });

      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
      expect(getRepoStatsMock.mock.calls[0]?.[1]).toBe(true);
    });
  });

  describe("cross-host sharing (issues #14199, #15546)", () => {
    const REPO_KEY = "github.test/acme/widgets";
    const persisted = {
      commitCount: 412,
      issueCount: 7,
      prCount: 3,
      providerId: PROVIDER_ID,
      lastUpdated: 1_000,
    };

    // Another host's reading, as a view of it on this Shell publishes it.
    function publishFrom(
      hostId: string,
      issueCount: number,
      prCount: number,
      receivedAt = Date.now()
    ) {
      const lastUpdated = Date.now();
      publishSharedRepoStats(
        REPO_KEY,
        {
          issueCount,
          prCount,
          lastUpdated,
          issueRefreshedAt: lastUpdated,
          prRefreshedAt: lastUpdated,
          hostId,
        },
        receivedAt
      );
    }

    function freshAnswer(
      issueCount: number,
      prCount: number,
      extra: Partial<ForgeRepositoryStats> = {}
    ): ForgeRepositoryStats {
      return {
        commitCount: 413,
        issueCount,
        prCount,
        loading: false,
        stale: false,
        lastUpdated: Date.now(),
        repoKey: REPO_KEY,
        ...extra,
      };
    }

    beforeEach(() => {
      window.localStorage.clear();
      window.__DAINTREE_HOST_ID__ = { id: "studio" };
      getRepoKeyMock.mockResolvedValue(REPO_KEY);
      getCurrentMock.mockResolvedValue({
        id: "test-project",
        path: "/srv/widgets",
        lastKnownStats: persisted,
      });
      onSwitchMock.mockReturnValue(() => {});
    });

    afterEach(() => {
      delete window.__DAINTREE_HOST_ID__;
      window.localStorage.clear();
    });

    it("shows the origin's record on the first paint at a host with no history of the project", async () => {
      publishFrom("local", 11, 5);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);
      const shownIssueCounts: Array<number | null> = [];

      const { result } = renderHook(() => {
        const value = useRepositoryStats();
        if (value.stats) shownIssueCounts.push(value.stats.issueCount);
        return value;
      });

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });
      // This host's own seed (7) never reaches the screen.
      expect(shownIssueCounts.every((count) => count === 11)).toBe(true);
      expect(result.current.stats?.prCount).toBe(5);
      // The commit count is this host's local git.
      expect(result.current.stats?.commitCount).toBe(412);
      expect(result.current.stats?.issueCountRefreshedAt).toBe(
        readSharedRepoStats(REPO_KEY)?.issueObservedAt
      );
      expect(getRepoKeyMock).toHaveBeenCalledWith("/srv/widgets");
      // A seed is never published as this host's reading.
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("local");
    });

    it("holds this host's seed until it knows the origin", async () => {
      publishFrom("local", 11, 5);
      const origin = createDeferred<string | null>();
      getRepoKeyMock.mockReturnValue(origin.promise);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoKeyMock).toHaveBeenCalled();
      });
      await wait(20);
      expect(result.current.stats).toBeNull();

      await act(async () => {
        origin.resolve(REPO_KEY);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });
    });

    it("holds the disk bootstrap until it knows the origin", async () => {
      publishFrom("local", 11, 5);
      getCurrentMock.mockResolvedValue({ id: "test-project", path: "/srv/widgets" });
      getFirstPageCacheMock.mockResolvedValue({
        providerId: PROVIDER_ID,
        projectPath: "/srv/widgets",
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        lastUpdated: 1_000,
        stats: { commitCount: 412, issueCount: 7, prCount: 3, lastUpdated: 1_000 },
      });
      const origin = createDeferred<string | null>();
      getRepoKeyMock.mockReturnValue(origin.promise);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);
      const shownIssueCounts: Array<number | null> = [];

      const { result } = renderHook(() => {
        const value = useRepositoryStats();
        if (value.stats) shownIssueCounts.push(value.stats.issueCount);
        return value;
      });

      await waitFor(() => {
        expect(getFirstPageCacheMock).toHaveBeenCalled();
      });
      await wait(20);
      expect(result.current.stats).toBeNull();

      await act(async () => {
        origin.resolve(REPO_KEY);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });
      expect(result.current.stats?.commitCount).toBe(412);
      expect(shownIssueCounts.every((count) => count === 11)).toBe(true);
    });

    it("drops the disk bootstrap of a project switched away from during the origin lookup", async () => {
      const projectA = { id: "a", path: "/srv/widgets" };
      const projectB = {
        id: "b",
        path: "/srv/gadgets",
        lastKnownStats: { ...persisted, commitCount: 50, issueCount: 1, prCount: 1 },
      };
      let currentProject: { id: string; path: string } = projectA;
      getCurrentMock.mockImplementation(async () => currentProject);
      let switchHandler: (() => void) | undefined;
      onSwitchMock.mockImplementation((callback: () => void) => {
        switchHandler = callback;
        return () => {};
      });
      getFirstPageCacheMock.mockResolvedValue({
        providerId: PROVIDER_ID,
        projectPath: "/srv/widgets",
        issues: { items: [], endCursor: null, hasNextPage: false },
        prs: { items: [], endCursor: null, hasNextPage: false },
        lastUpdated: 1_000,
        stats: { commitCount: 412, issueCount: 7, prCount: 3, lastUpdated: 1_000 },
      });
      const originA = createDeferred<string | null>();
      getRepoKeyMock.mockImplementation((path: string) =>
        path === "/srv/widgets" ? originA.promise : Promise.resolve(null)
      );
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);

      const { result } = renderHook(() => useRepositoryStats());
      // The poll's read of the project, then the bootstrap's two: it is now
      // waiting on the origin lookup.
      await waitFor(() => {
        expect(getRepoKeyMock).toHaveBeenCalledWith("/srv/widgets");
        expect(getCurrentMock).toHaveBeenCalledTimes(3);
      });

      currentProject = projectB;
      act(() => {
        switchHandler?.();
      });
      await act(async () => {
        originA.resolve(REPO_KEY);
        await Promise.resolve();
      });

      // B seeds from its own record, not A's cached counts.
      await waitFor(() => {
        expect(result.current.stats?.commitCount).toBe(50);
      });
      await wait(20);
      expect(result.current.stats?.commitCount).toBe(50);
      expect(result.current.stats?.issueCount).toBe(1);
    });

    it("keeps the record over a cached answer from a host it has no entry from", async () => {
      publishFrom("local", 11, 5);
      const poll = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(poll.promise);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });

      // An older reading of this host's that this Shell never received.
      await act(async () => {
        poll.resolve(freshAnswer(7, 3, { countsSource: "memory-cache" }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.isValidating).toBe(false);
      });

      expect(result.current.stats?.issueCount).toBe(11);
      expect(result.current.stats?.commitCount).toBe(413);
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("local");
    });

    it("carries a dropdown's list total, read back from the local host's hot cache, onto the record (#16866)", async () => {
      // A local view with a paired host: another host's reading says 1, and
      // this host has never answered live, so no clock offset was measured.
      delete window.__DAINTREE_HOST_ID__;
      pairedHostRef.current = true;
      const now = Date.now();
      publishFrom("studio", 1, 1, now - 5_000);
      // The dropdown's fresh empty list made the host hold 0; the toolbar's
      // follow-up refresh reads that back from the host's memory cache.
      getRepoStatsMock.mockResolvedValueOnce(
        freshAnswer(0, 1, {
          countsSource: "memory-cache",
          lastUpdated: now - 1_000,
          issueCountRefreshedAt: now - 1_000,
          prCountRefreshedAt: now - 1_000,
        })
      );

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(readSharedRepoStats(REPO_KEY)?.issueCount).toBe(0);
      });
      expect(result.current.sharedCounts).toBe(true);
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(0);
      });

      // The other host's later answer replays the 1 it read before the close:
      // it arrives after the correction but observed the count earlier.
      publishSharedRepoStats(REPO_KEY, {
        issueCount: 1,
        prCount: 1,
        lastUpdated: Date.now(),
        issueRefreshedAt: Date.now() - 60_000,
        prRefreshedAt: Date.now(),
        hostId: "studio",
      });
      await waitFor(() => {
        expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("studio");
      });

      expect(readSharedRepoStats(REPO_KEY)?.issueCount).toBe(0);
      expect(result.current.stats?.issueCount).toBe(0);
    });

    it("shares in a local view once a host is paired", async () => {
      delete window.__DAINTREE_HOST_ID__;
      pairedHostRef.current = true;
      publishFrom("studio", 11, 5);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });
      expect(result.current.sharedCounts).toBe(true);
      expect(getRepoKeyMock).toHaveBeenCalledWith("/srv/widgets");
    });

    it("shares one record whichever forge account each host is signed in to", async () => {
      publishFrom("local", 11, 5);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });
      expect(getCurrentUserMock).not.toHaveBeenCalled();
    });

    it("makes a fresh poll here the record's newest reading", async () => {
      publishFrom("local", 11, 5);
      const poll = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(poll.promise);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });

      const answer = freshAnswer(0, 6);
      await act(async () => {
        poll.resolve(answer);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(0);
      });
      expect(result.current.stats?.prCount).toBe(6);
      expect(result.current.freshnessLevel).toBe("fresh");
      expect(readSharedRepoStats(REPO_KEY)).toMatchObject({
        issueCount: 0,
        prCount: 6,
        hostId: "studio",
        sourceUpdatedAt: answer.lastUpdated,
      });
    });

    it("follows a poll another window publishes", async () => {
      getRepoStatsMock.mockResolvedValue(freshAnswer(9, 4));
      // What that window will write once this view has polled, captured here
      // and removed so this view only hears of it through the storage event.
      publishFrom("build-box", 12, 8, Date.now() + 5_000);
      const key = Object.keys(window.localStorage).find((k) => k.includes('"build-box"'))!;
      const value = window.localStorage.getItem(key)!;
      window.localStorage.removeItem(key);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(9);
      });
      const lastUpdated = result.current.lastUpdated;

      await act(async () => {
        window.localStorage.setItem(key, value);
        window.dispatchEvent(new StorageEvent("storage", { key }));
        await Promise.resolve();
      });

      expect(result.current.stats?.issueCount).toBe(12);
      expect(result.current.stats?.prCount).toBe(8);
      expect(result.current.stats?.commitCount).toBe(413);
      expect(result.current.lastUpdated).toBe(lastUpdated);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    it("follows a poll another view in this window publishes", async () => {
      getRepoStatsMock.mockResolvedValue(freshAnswer(9, 4));

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(9);
      });

      await act(async () => {
        publishFrom("build-box", 12, 8);
        await Promise.resolve();
      });

      expect(result.current.stats?.issueCount).toBe(12);
      expect(getRepoStatsMock).toHaveBeenCalledTimes(1);
    });

    it("ignores storage changes to other repositories", async () => {
      getRepoStatsMock.mockResolvedValue(freshAnswer(9, 4));
      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(9);
      });
      const shown = result.current.stats;

      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", { key: "daintree:unrelated" }));
        await Promise.resolve();
      });

      expect(result.current.stats).toBe(shown);
    });

    it("keeps the record through this host's stale and failed answers", async () => {
      publishFrom("local", 11, 5);
      const poll = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(poll.promise);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });

      await act(async () => {
        poll.resolve({
          commitCount: 412,
          issueCount: 7,
          prCount: 3,
          loading: false,
          stale: true,
          lastUpdated: Date.now(),
          repoKey: REPO_KEY,
        });
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.isValidating).toBe(false);
      });
      expect(result.current.stats?.issueCount).toBe(11);

      getRepoStatsMock.mockRejectedValue(new Error("Network unreachable"));
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.stats?.issueCount).toBe(11);
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("local");
    });

    it("never republishes a reading this host already published", async () => {
      const answer = freshAnswer(9, 4);
      getRepoStatsMock.mockResolvedValue(answer);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("studio");
      });

      // Another host reads newer counts; this host then serves its own reading
      // again (a cache hit, or the poll's broadcast arriving after its answer).
      publishFrom("local", 11, 5);
      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.stats?.issueCount).toBe(11);
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("local");
    });

    it("shows the record over a switch-back restore", async () => {
      getRepoStatsMock.mockResolvedValueOnce(freshAnswer(9, 4));
      const first = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(first.result.current.stats?.issueCount).toBe(9);
      });
      first.unmount();

      // Another host read newer counts while this view was away.
      publishFrom("local", 11, 5);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);

      const second = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(second.result.current.stats?.issueCount).toBe(11);
      });
      expect(second.result.current.stats?.commitCount).toBe(413);
    });

    it("stops sharing once the issue count comes from another provider", async () => {
      publishFrom("local", 11, 5);
      const poll = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(poll.promise);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(11);
      });

      // No repo key: an issues provider now owns the issue count.
      await act(async () => {
        poll.resolve(freshAnswer(2, 4, { repoKey: undefined }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(2);
      });

      await act(async () => {
        publishFrom("build-box", 12, 8);
        await Promise.resolve();
      });
      expect(result.current.stats?.issueCount).toBe(2);
      expect(result.current.sharedCounts).toBe(false);

      // The next fetch goes by what the answer said, not a stale lookup.
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);
      act(() => {
        void result.current.refresh();
      });
      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalledTimes(2);
      });
      expect(result.current.stats?.issueCount).toBe(2);
    });

    it("stops sharing on a stale answer that names no origin", async () => {
      publishFrom("local", 11, 5);
      const poll = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(poll.promise);

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.sharedCounts).toBe(true);
      });

      // An issues provider was just bound and couldn't answer: the blend is
      // stale, and no one origin stands behind it.
      await act(async () => {
        poll.resolve(freshAnswer(0, 4, { repoKey: undefined, stale: true }));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.sharedCounts).toBe(false);
      });
      // This host's own preserved count, not the code forge's shared one.
      expect(result.current.stats?.issueCount).toBe(7);
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("local");
    });

    it("shares nothing for a project whose counts have no single origin", async () => {
      publishFrom("local", 11, 5);
      getRepoKeyMock.mockResolvedValue(null);
      getRepoStatsMock.mockReturnValue(createDeferred<ForgeRepositoryStats>().promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(7);
      });
    });

    it("falls back to this host's counts when it can't name the origin", async () => {
      getRepoKeyMock.mockRejectedValue(new Error("No handler registered"));
      getRepoStatsMock.mockResolvedValue(freshAnswer(9, 4));

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(9);
      });
      expect(result.current.error).toBeNull();
      // The answer named the origin, so its reading still joins the record.
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("studio");
    });

    it("does no cross-host work in a local-only install", async () => {
      delete window.__DAINTREE_HOST_ID__;
      publishFrom("studio", 11, 5);
      const storedBefore = Object.entries(window.localStorage).sort();
      const poll = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(poll.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(7);
      });
      await act(async () => {
        poll.resolve(freshAnswer(9, 4));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(9);
      });
      await act(async () => {
        publishFrom("build-box", 12, 8);
        await Promise.resolve();
      });

      expect(result.current.stats?.issueCount).toBe(9);
      expect(result.current.sharedCounts).toBe(false);
      expect(getRepoKeyMock).not.toHaveBeenCalled();
      expect(readSharedRepoStats(REPO_KEY)?.hostId).toBe("build-box");
      expect(
        Object.entries(window.localStorage)
          .filter(([key]) => !key.includes('"build-box"'))
          .sort()
      ).toEqual(storedBefore);
    });
  });

  describe("persisted project-record seed (issue #11078)", () => {
    const persisted = {
      commitCount: 412,
      issueCount: 7,
      prCount: 3,
      providerId: PROVIDER_ID,
      lastUpdated: 1000,
    };

    beforeEach(() => {
      getCurrentMock.mockResolvedValue({
        id: "test-project",
        path: "/repo/a",
        lastKnownStats: persisted,
      });
      onSwitchMock.mockReturnValue(() => {});
    });

    it("renders the persisted counts before the first poll resolves, without a skeleton", async () => {
      const deferred = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(deferred.promise);

      const { result } = renderHook(() => useRepositoryStats());

      // The whole point of the issue: real numbers are on screen while the
      // network poll is still in flight, so the pills never resize from an
      // em-dash placeholder.
      await waitFor(() => {
        expect(result.current.stats?.commitCount).toBe(412);
      });
      expect(result.current.stats?.issueCount).toBe(7);
      expect(result.current.stats?.prCount).toBe(3);
      expect(result.current.loading).toBe(false);
      expect(result.current.freshnessLevel).toBe("stale-disk");
      expect(result.current.error).toBeNull();

      // ...and the refresh behind it still reconciles.
      await act(async () => {
        deferred.resolve({
          commitCount: 413,
          issueCount: 9,
          prCount: 4,
          loading: false,
          stale: false,
          lastUpdated: Date.now(),
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(9);
        expect(result.current.freshnessLevel).toBe("fresh");
      });
    });

    it("falls back to the record once the in-memory cache is past its freshness window", async () => {
      // Land a fresh result whose fetch time is already outside the 90s window,
      // so the switch-back cache holds an entry that is present but no longer
      // reusable — the case the module cache alone cannot cover, and the reason
      // the record exists. Its counts differ from the record's, so whichever
      // one seeds is unambiguous.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 999,
        issueCount: 42,
        prCount: 8,
        loading: false,
        stale: false,
        lastUpdated: Date.now() - FRESH_THRESHOLD_MS - 1_000,
      });

      const first = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(first.result.current.stats?.issueCount).toBe(42);
      });
      first.unmount();

      // Remount: the cached entry is too old to reuse, so the record must seed.
      const pending = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(pending.promise);

      const second = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(second.result.current.stats?.issueCount).toBe(7);
      });
      expect(second.result.current.stats?.commitCount).toBe(412);
      expect(second.result.current.freshnessLevel).toBe("stale-disk");
      // A background revalidation still runs — the seed is not a substitute.
      expect(getRepoStatsMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        pending.resolve({
          commitCount: 412,
          issueCount: 7,
          prCount: 3,
          loading: false,
          stale: false,
          lastUpdated: Date.now(),
        });
        await Promise.resolve();
      });
    });

    it("reuses the commit count but not the forge counts when the provider no longer matches", async () => {
      // The repo now resolves to a different provider: its issue/PR numbers are
      // not ours to show (#10761). The commit count is local git and survives.
      getCurrentMock.mockResolvedValue({
        id: "test-project",
        path: "/repo/a",
        lastKnownStats: { ...persisted, providerId: "other.forge.provider" },
      });
      const deferred = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(deferred.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.commitCount).toBe(412);
      });
      expect(result.current.stats?.issueCount).toBeNull();
      expect(result.current.stats?.prCount).toBeNull();

      await act(async () => {
        deferred.resolve({
          commitCount: 412,
          issueCount: 1,
          prCount: 1,
          loading: false,
          stale: false,
          lastUpdated: Date.now(),
        });
        await Promise.resolve();
      });
    });

    it("never resurrects a previous error through the seed", async () => {
      // Drive a real failure first, so "no error" on the remount is a fact about
      // the seed rather than a fresh-mount default.
      getRepoStatsMock.mockRejectedValue(new Error("Bad credentials"));

      const first = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(first.result.current.error).toBe("Bad credentials");
      });
      first.unmount();

      const pending = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(pending.promise);

      const second = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(second.result.current.stats?.issueCount).toBe(7);
      });
      // The record carries counts, never a failure — the previous error is gone.
      expect(second.result.current.error).toBeNull();
      expect(second.result.current.errorSeverity).toBeNull();
      expect(second.result.current.isTokenError).toBe(false);

      await act(async () => {
        pending.resolve({
          commitCount: 412,
          issueCount: 7,
          prCount: 3,
          loading: false,
          stale: false,
          lastUpdated: Date.now(),
        });
        await Promise.resolve();
      });
    });

    it("holds the seeded counts through a failed poll instead of flashing dashes", async () => {
      // `applyStatsResult` only records preserved counts on a *fresh* result, and
      // the seed is stale by construction — so the seed has to prime the
      // preservation ref itself, or the first failed poll erases what it painted.
      const deferred = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(deferred.promise);

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(7);
      });

      await act(async () => {
        deferred.resolve({
          commitCount: 412,
          issueCount: null,
          prCount: null,
          loading: false,
          stale: true,
          error: "Network unreachable",
          lastUpdated: 1000,
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.error).toBe("Network unreachable");
      });
      expect(result.current.stats?.issueCount).toBe(7);
      expect(result.current.stats?.prCount).toBe(3);
    });

    it("does not let a recently-dated stale result suppress the reactivation refresh", async () => {
      // #10765 skips the network on a reactivation when the last result is still
      // inside the freshness window. That skip must key off a *genuinely fresh*
      // result: a stale one (a seed, or a disk fallback like this) carries the
      // fetch time of the poll that produced it, which can easily look recent —
      // and skipping on that basis strands the toolbar on counts it never
      // reconciles.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 412,
        issueCount: 7,
        prCount: 3,
        loading: false,
        stale: true,
        lastUpdated: Date.now(),
      });

      const { result } = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(result.current.isStale).toBe(true);
      });
      const afterFirstPoll = getRepoStatsMock.mock.calls.length;

      // Reactivate (tab focus). Nothing fresh has landed, so the network must run.
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(getRepoStatsMock.mock.calls.length).toBeGreaterThan(afterFirstPoll);
      });
    });

    it("prefers a fresh in-memory switch-back entry over the persisted record", async () => {
      // The module cache is the fresh tier; the record is the stale fallback. A
      // hit on the former must win outright — not be downgraded to `stale-disk`,
      // and not be replaced by the record's older numbers.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 999,
        issueCount: 42,
        prCount: 8,
        loading: false,
        stale: false,
        lastUpdated: Date.now(),
      });

      const first = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(first.result.current.stats?.issueCount).toBe(42);
      });
      first.unmount();

      // Remount with the network parked, so only a restore can supply values —
      // whichever tier wins is the one under test, not the poll.
      const pending = createDeferred<ForgeRepositoryStats>();
      getRepoStatsMock.mockReturnValue(pending.promise);

      const second = renderHook(() => useRepositoryStats());
      await waitFor(() => {
        expect(second.result.current.stats).not.toBeNull();
      });

      expect(second.result.current.stats?.issueCount).toBe(42);
      expect(second.result.current.stats?.commitCount).toBe(999);
      expect(second.result.current.freshnessLevel).toBe("fresh");

      await act(async () => {
        pending.resolve({
          commitCount: 999,
          issueCount: 42,
          prCount: 8,
          loading: false,
          stale: false,
          lastUpdated: Date.now(),
        });
        await Promise.resolve();
      });
    });

    it("holds the seeded counts when the provider is still activating in main", async () => {
      // Main returns a provider-less snapshot (null forge counts, no fetch time)
      // while its plugin activates, even though this side already resolved a
      // provider. Applying those nulls verbatim would knock the freshly-seeded
      // pills straight back to em-dashes — the exact shift this issue is about.
      getRepoStatsMock.mockResolvedValue({
        commitCount: 412,
        issueCount: null,
        prCount: null,
        loading: false,
      });

      const { result } = renderHook(() => useRepositoryStats());

      await waitFor(() => {
        expect(getRepoStatsMock).toHaveBeenCalled();
      });
      await waitFor(() => {
        expect(result.current.stats?.issueCount).toBe(7);
      });
      expect(result.current.stats?.prCount).toBe(3);
    });
  });
});
