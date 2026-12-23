// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateStorage } from "zustand/middleware";
import type { PersistWriteMerge } from "../persistence/persistWriteMerge";

type StorageMock = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  clear?: () => void;
};

const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function installLocalStorage(value: StateStorage): void {
  Object.defineProperty(globalThis, "localStorage", {
    value,
    configurable: true,
    writable: true,
  });
}

function installThrowingLocalStorageGetter(error: Error): void {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw error;
    },
  });
}

function restoreLocalStorage(): void {
  if (originalLocalStorageDescriptor) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
    return;
  }

  delete (globalThis as Partial<typeof globalThis>).localStorage;
}

function createStorageMock(overrides: Partial<StorageMock> = {}): StorageMock {
  const storage = new Map<string, string>();

  return {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => {
      storage.set(key, value);
    },
    removeItem: (key) => {
      storage.delete(key);
    },
    clear: () => {
      storage.clear();
    },
    ...overrides,
  };
}

type PerfMarkRecord = {
  mark: string;
  meta?: Record<string, unknown>;
};

function seedPerfMarks(): PerfMarkRecord[] {
  const buffer: PerfMarkRecord[] = [];
  (window as Window & typeof globalThis).__DAINTREE_PERF_MARKS__ =
    buffer as unknown as typeof window.__DAINTREE_PERF_MARKS__;
  return buffer;
}

function clearPerfMarks(): void {
  delete (window as Window & typeof globalThis).__DAINTREE_PERF_MARKS__;
}

afterEach(() => {
  restoreLocalStorage();
  clearPerfMarks();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("persistence boundary hardening", () => {
  it("urlHistoryStore keeps recording visits when storage writes fail", async () => {
    installLocalStorage(
      createStorageMock({
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      })
    );

    const { useUrlHistoryStore } = await import("../urlHistoryStore");

    expect(() => {
      useUrlHistoryStore.getState().recordVisit("proj-1", "https://example.com", "Example");
    }).not.toThrow();

    expect(useUrlHistoryStore.getState().entries["proj-1"]).toEqual([
      expect.objectContaining({
        url: "https://example.com/",
        title: "Example",
        visitCount: 1,
      }),
    ]);
  });

  it("preferencesStore falls back cleanly when the localStorage getter throws", async () => {
    installThrowingLocalStorageGetter(new Error("SecurityError"));

    const { usePreferencesStore } = await import("../preferencesStore");

    expect(() => {
      usePreferencesStore.getState().setShowDeveloperTools(true);
    }).not.toThrow();

    expect(usePreferencesStore.getState().showDeveloperTools).toBe(true);
  });

  it("toolbarPreferencesStore updates state when storage writes fail", async () => {
    installLocalStorage(
      createStorageMock({
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      })
    );

    const { useToolbarPreferencesStore } = await import("../toolbarPreferencesStore");

    expect(() => {
      useToolbarPreferencesStore.getState().setAlwaysShowDevServer(true);
    }).not.toThrow();

    expect(useToolbarPreferencesStore.getState().launcher.alwaysShowDevServer).toBe(true);
  });

  it("twoPaneSplitStore still commits ratios when persistence writes fail", async () => {
    installLocalStorage(
      createStorageMock({
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      })
    );

    const { useTwoPaneSplitStore } = await import("../twoPaneSplitStore");

    expect(() => {
      useTwoPaneSplitStore.getState().commitRatioIfChanged("wt-1", 0.67, ["panel-a", "panel-b"]);
    }).not.toThrow();

    expect(useTwoPaneSplitStore.getState().ratioByWorktreeId["wt-1"]).toEqual({
      ratio: 0.67,
      panels: ["panel-a", "panel-b"],
    });
  });

  it("worktreeFilterStore remains usable when hydration reads throw", async () => {
    installLocalStorage(
      createStorageMock({
        getItem: () => {
          throw new Error("SecurityError");
        },
      })
    );

    const { useWorktreeFilterStore } = await import("../worktreeFilterStore");

    expect(() => {
      useWorktreeFilterStore.getState().pinWorktree("wt-1");
    }).not.toThrow();

    expect(useWorktreeFilterStore.getState().pinnedWorktrees).toEqual(["wt-1"]);
  });

  it("safeJSONParse returns fallback and logs context on malformed JSON", async () => {
    installLocalStorage(createStorageMock());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { safeJSONParse } = await import("../persistence/safeStorage");

    const result = safeJSONParse<{ value: number } | null>(
      "{not-json",
      { store: "testStore", key: "test-key" },
      null
    );

    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const payload = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload).toMatchObject({ store: "testStore", key: "test-key" });
    expect(typeof payload.error).toBe("string");
  });

  it("safeJSONParse returns fallback silently when raw value is null", async () => {
    installLocalStorage(createStorageMock());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { safeJSONParse } = await import("../persistence/safeStorage");

    const result = safeJSONParse<number>(null, { store: "testStore", key: "test-key" }, 42);

    expect(result).toBe(42);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("createSafeJSONStorage.getItem returns null and logs when persisted JSON is corrupt", async () => {
    installLocalStorage(
      createStorageMock({
        getItem: (key) => (key === "test-persist-key" ? "{corrupt" : null),
      })
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");

    const storage = createSafeJSONStorage<{ value: number }>();
    const result = storage.getItem("test-persist-key");

    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({ key: "test-persist-key" });
  });

  it("createSafeJSONStorage round-trips healthy state via setItem/getItem", async () => {
    installLocalStorage(createStorageMock());

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");

    const storage = createSafeJSONStorage<{ value: number }>();
    storage.setItem("round-trip-key", { state: { value: 7 }, version: 1 });

    expect(storage.getItem("round-trip-key")).toEqual({ state: { value: 7 }, version: 1 });
  });

  it("createSafeJSONStorage mergeOnWrite reconciles concurrent project-view writes without clobbering (#11351)", async () => {
    const backing = new Map<string, string>();
    installLocalStorage({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        backing.set(key, value);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");

    type Sessions = { sessions: Record<string, { v: string }> };
    const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
      if (!onDisk) return incoming;
      return {
        version: incoming.version,
        state: {
          sessions: mergeRecordByWriterDelta(
            baseline?.state.sessions ?? {},
            incoming.state.sessions,
            onDisk.state.sessions ?? {}
          ),
        },
      };
    };
    const KEY = "merge-sessions";
    const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });
    const diskSessions = () =>
      (JSON.parse(backing.get(KEY) ?? "null") as { state: Sessions } | null)?.state.sessions;
    const backupSessions = () =>
      (JSON.parse(backing.get(`${KEY}.__bak`) ?? "null") as { state: Sessions } | null)?.state
        .sessions;

    // Two views hydrate the same (empty) shared baseline.
    const viewA = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    const viewB = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    viewA.getItem(KEY);
    viewB.getItem(KEY);

    // View B writes its own project's session.
    viewB.setItem(KEY, val({ b: { v: "b" } }));
    // Stale view A — which never saw B's write — writes its own project's session.
    viewA.setItem(KEY, val({ a: { v: "a" } }));

    // Neither view's entry was dropped, and the backup tracks the merged result.
    expect(diskSessions()).toEqual({ a: { v: "a" }, b: { v: "b" } });
    expect(backupSessions()).toEqual({ a: { v: "a" }, b: { v: "b" } });

    // A third view hydrated now, while both entries exist.
    const viewC = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    viewC.getItem(KEY);

    // View A intentionally clears its own entry.
    viewA.setItem(KEY, val({}));
    expect(diskSessions()).toEqual({ b: { v: "b" } });

    // The stale third view still carries `a` in memory and writes an unrelated
    // addition — `a` must NOT be resurrected, and `b`/`c` survive.
    viewC.setItem(KEY, val({ a: { v: "a" }, b: { v: "b" }, c: { v: "c" } }));
    expect(diskSessions()).toEqual({ b: { v: "b" }, c: { v: "c" } });

    // A freshly-hydrating view observes the final converged state.
    const viewFresh = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    expect(viewFresh.getItem(KEY)).toEqual(val({ b: { v: "b" }, c: { v: "c" } }));
  });

  it("createSafeJSONStorage mergeOnWrite advances the baseline to the writer's snapshot, not the merged result (#11351)", async () => {
    const backing = new Map<string, string>();
    installLocalStorage({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        backing.set(key, value);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");

    type Sessions = { sessions: Record<string, { v: string }> };
    const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
      if (!onDisk) return incoming;
      return {
        version: incoming.version,
        state: {
          sessions: mergeRecordByWriterDelta(
            baseline?.state.sessions ?? {},
            incoming.state.sessions,
            onDisk.state.sessions ?? {}
          ),
        },
      };
    };
    const KEY = "merge-baseline";
    const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });
    const diskSessions = () =>
      (JSON.parse(backing.get(KEY) ?? "null") as { state: Sessions } | null)?.state.sessions;

    const viewA = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    viewA.getItem(KEY);
    viewA.setItem(KEY, val({ a: { v: "a" } })); // baseline advances to { a }

    // A sibling adds `b` on disk; the merged disk is now { a, b } but view A's
    // baseline must remain { a } — folding `b` into the baseline would make the
    // next unchanged write look like an intentional deletion of `b`.
    backing.set(KEY, JSON.stringify(val({ a: { v: "a" }, b: { v: "b" } })));

    // View A writes an unchanged snapshot repeatedly; `b` must survive every time.
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(diskSessions()).toEqual({ a: { v: "a" }, b: { v: "b" } });
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(diskSessions()).toEqual({ a: { v: "a" }, b: { v: "b" } });
  });

  it("createDebouncedSafeJSONStorage mergeOnWrite reads disk at flush time, not enqueue time (#11351)", async () => {
    vi.useFakeTimers();
    try {
      const backing = new Map<string, string>();
      installLocalStorage({
        getItem: (key) => backing.get(key) ?? null,
        setItem: (key, value) => {
          backing.set(key, value);
        },
        removeItem: (key) => {
          backing.delete(key);
        },
      });

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");

      type Sessions = { sessions: Record<string, { v: string }> };
      const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
        if (!onDisk) return incoming;
        return {
          version: incoming.version,
          state: {
            sessions: mergeRecordByWriterDelta(
              baseline?.state.sessions ?? {},
              incoming.state.sessions,
              onDisk.state.sessions ?? {}
            ),
          },
        };
      };
      const KEY = "merge-debounced";
      const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });
      const diskSessions = () =>
        (JSON.parse(backing.get(KEY) ?? "null") as { state: Sessions } | null)?.state.sessions;

      const viewA = createDebouncedSafeJSONStorage<Sessions>(300, { mergeOnWrite: mergeSessions });
      viewA.getItem(KEY); // hydrate empty → baseline null
      viewA.setItem(KEY, val({ a: { v: "a" } }));
      vi.advanceTimersByTime(400); // flush → disk { a }, baseline { a }

      // Enqueue a change, THEN a sibling writes `b` before the debounce fires.
      viewA.setItem(KEY, val({ a: { v: "a2" } }));
      backing.set(KEY, JSON.stringify(val({ a: { v: "a" }, b: { v: "b" } })));
      vi.advanceTimersByTime(400); // flush must read disk NOW and preserve `b`

      expect(diskSessions()).toEqual({ a: { v: "a2" }, b: { v: "b" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("createSafeJSONStorage mergeOnWrite re-applies a deletion even when the merged bytes repeat (#11351)", async () => {
    const backing = new Map<string, string>();
    installLocalStorage({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        backing.set(key, value);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");

    type Sessions = { sessions: Record<string, { v: string }> };
    const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
      if (!onDisk) return incoming;
      return {
        version: incoming.version,
        state: {
          sessions: mergeRecordByWriterDelta(
            baseline?.state.sessions ?? {},
            incoming.state.sessions,
            onDisk.state.sessions ?? {}
          ),
        },
      };
    };
    const KEY = "merge-dedup";
    const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });
    const diskSessions = () =>
      (JSON.parse(backing.get(KEY) ?? "null") as { state: Sessions } | null)?.state.sessions;

    const viewA = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    viewA.getItem(KEY); // baseline null
    viewA.setItem(KEY, val({ a: { v: "a" } })); // disk { a }, baseline { a }

    // A sibling deletes `a`; view A's unchanged write of `{a}` merges to `{}`
    // (a is gone from disk and unchanged by A). This is the merged output a naive
    // dedup would cache.
    backing.set(KEY, JSON.stringify(val({})));
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(diskSessions()).toEqual({});

    // A sibling re-adds `a`, then view A intentionally deletes it. The merge again
    // yields `{}` — identical bytes — so a merged-output dedup would WRONGLY skip
    // the write and leave the sibling's re-added `a` on disk.
    backing.set(KEY, JSON.stringify(val({ a: { v: "sibling" } })));
    viewA.setItem(KEY, val({}));
    expect(diskSessions()).toEqual({});
  });

  it("createSafeJSONStorage mergeOnWrite skips a repeated write only while the disk still holds its own bytes (#11351)", async () => {
    const backing = new Map<string, string>();
    let primaryWrites = 0;
    installLocalStorage({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        if (!key.endsWith(".__bak")) primaryWrites += 1;
        backing.set(key, value);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");

    type Sessions = { sessions: Record<string, { v: string }> };
    const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
      if (!onDisk) return incoming;
      return {
        version: incoming.version,
        state: {
          sessions: mergeRecordByWriterDelta(
            baseline?.state.sessions ?? {},
            incoming.state.sessions,
            onDisk.state.sessions ?? {}
          ),
        },
      };
    };
    const KEY = "merge-skip";
    const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });
    const diskSessions = () =>
      (JSON.parse(backing.get(KEY) ?? "null") as { state: Sessions } | null)?.state.sessions;

    const viewA = createSafeJSONStorage<Sessions>({ mergeOnWrite: mergeSessions });
    viewA.getItem(KEY);
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    // Repeats keep merging until one reproduces the disk bytes exactly (here
    // the second, since the merger reorders `version` ahead of `state`); only
    // repeats after that fixed point are skipped.
    for (let i = 0; i < 5; i += 1) viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(primaryWrites).toBe(3);

    // A sibling rewrites the key: the next unchanged write must merge again.
    backing.set(KEY, JSON.stringify(val({ a: { v: "sibling" }, b: { v: "b" } })));
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(primaryWrites).toBe(4);
    expect(diskSessions()).toEqual({ a: { v: "sibling" }, b: { v: "b" } });

    // The key is cleared out from under the writer: the unchanged write lands
    // again, exactly as it did before the skip existed.
    backing.delete(KEY);
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(primaryWrites).toBe(5);
    expect(diskSessions()).toEqual({ a: { v: "a" } });

    // Once settled again, a lost backup still defeats the skip and is repaired.
    for (let i = 0; i < 5; i += 1) viewA.setItem(KEY, val({ a: { v: "a" } }));
    const settledWrites = primaryWrites;
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(primaryWrites).toBe(settledWrites);
    backing.delete(`${KEY}.__bak`);
    viewA.setItem(KEY, val({ a: { v: "a" } }));
    expect(primaryWrites).toBe(settledWrites + 1);
    expect(backing.get(`${KEY}.__bak`)).toBe(backing.get(KEY));
  });

  it("createSafeJSONStorage mergeOnWrite keeps writing until a repeated snapshot reaches a fixed point (#11351)", async () => {
    const backing = new Map<string, string>();
    installLocalStorage({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        backing.set(key, value);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");

    // Mirrors toolbarPreferencesStore: a baseline from an older schema version
    // defers wholly to disk, and only the next write applies the writer's value.
    type Order = { order: string };
    const mergeOrder: PersistWriteMerge<Order> = ({ baseline, onDisk, incoming }) => {
      if (!onDisk) return incoming;
      if (baseline && baseline.version !== incoming.version) {
        return { version: incoming.version, state: onDisk.state };
      }
      return incoming;
    };
    const KEY = "merge-fixed-point";
    backing.set(KEY, JSON.stringify({ state: { order: "old" }, version: 1 }));

    const view = createSafeJSONStorage<Order>({ mergeOnWrite: mergeOrder });
    view.getItem(KEY); // baseline at version 1
    view.setItem(KEY, { state: { order: "mine" }, version: 2 });
    expect(JSON.parse(backing.get(KEY)!).state.order).toBe("old");
    view.setItem(KEY, { state: { order: "mine" }, version: 2 });
    expect(JSON.parse(backing.get(KEY)!).state.order).toBe("mine");
  });

  it("cliAvailabilityStore loadCache discards corrupt persisted cache without throwing", async () => {
    installLocalStorage(
      createStorageMock({
        getItem: (key) => (key === "daintree:cliAvailability:v3" ? "{corrupt" : null),
      })
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { useCliAvailabilityStore } = await import("../cliAvailabilityStore");

    expect(() => useCliAvailabilityStore.getState().initialize()).not.toThrow();
    expect(useCliAvailabilityStore.getState().hasRealData).toBe(false);
    const matching = warnSpy.mock.calls.find(
      (call) => (call[1] as Record<string, unknown> | undefined)?.store === "cliAvailabilityStore"
    );
    expect(matching).toBeDefined();
  });

  it("createResilientStorage emits a set mark with ok:true and storage:'localStorage' on successful write", async () => {
    installLocalStorage(createStorageMock());
    const marks = seedPerfMarks();

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    const payload = { state: { value: 42 }, version: 1 };
    storage.setItem("tel-set-key", payload);

    const setMarks = marks.filter((m) => m.mark === "persistence_localstorage_set");
    expect(setMarks).toHaveLength(1);
    const meta = setMarks[0]?.meta ?? {};
    expect(meta.key).toBe("tel-set-key");
    expect(meta.ok).toBe(true);
    expect(meta.storage).toBe("localStorage");
    expect(meta.payloadBytes).toBe(new TextEncoder().encode(JSON.stringify(payload)).length);
    expect(typeof meta.durationMs).toBe("number");
    expect(Number.isFinite(meta.durationMs as number)).toBe(true);
    expect((meta.durationMs as number) >= 0).toBe(true);
  });

  it("createResilientStorage emits a get mark with ok:true and storage:'localStorage' on successful read", async () => {
    installLocalStorage(createStorageMock());
    const marks = seedPerfMarks();

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();
    const payload = { state: { value: 1 }, version: 1 };
    storage.setItem("tel-get-key", payload);
    marks.length = 0;

    storage.getItem("tel-get-key");

    const getMarks = marks.filter((m) => m.mark === "persistence_localstorage_get");
    expect(getMarks).toHaveLength(1);
    const meta = getMarks[0]?.meta ?? {};
    expect(meta.key).toBe("tel-get-key");
    expect(meta.ok).toBe(true);
    expect(meta.storage).toBe("localStorage");
    expect(meta.payloadBytes).toBe(new TextEncoder().encode(JSON.stringify(payload)).length);
    expect(typeof meta.durationMs).toBe("number");
    expect(Number.isFinite(meta.durationMs as number)).toBe(true);
    expect((meta.durationMs as number) >= 0).toBe(true);
  });

  it("createResilientStorage emits a get mark with ok:false and storage:'localStorage' when the localStorage read throws", async () => {
    const throwingGetItem = vi.fn(() => {
      throw new Error("SecurityError");
    });
    installLocalStorage(
      createStorageMock({
        getItem: throwingGetItem,
      })
    );
    const marks = seedPerfMarks();

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    expect(() => storage.getItem("tel-err-key")).not.toThrow();

    const getMarks = marks.filter((m) => m.mark === "persistence_localstorage_get");
    expect(getMarks).toHaveLength(1);
    const meta = getMarks[0]?.meta ?? {};
    expect(meta.key).toBe("tel-err-key");
    expect(meta.ok).toBe(false);
    expect(meta.storage).toBe("localStorage");
    expect(meta.payloadBytes).toBeNull();
    expect(typeof meta.durationMs).toBe("number");
    expect(Number.isFinite(meta.durationMs as number)).toBe(true);
  });

  it("createResilientStorage flips storage to 'memory' and stops hitting broken localStorage after fallback", async () => {
    const throwingSetItem = vi.fn(() => {
      throw new Error("QuotaExceededError");
    });
    installLocalStorage(
      createStorageMock({
        setItem: throwingSetItem,
      })
    );
    const marks = seedPerfMarks();

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    storage.setItem("fallback-key", { state: { value: 1 }, version: 1 });
    storage.setItem("fallback-key-2", { state: { value: 2 }, version: 1 });

    const setMarks = marks.filter((m) => m.mark === "persistence_localstorage_set");
    expect(setMarks).toHaveLength(2);
    expect(setMarks[0]?.meta?.storage).toBe("localStorage");
    expect(setMarks[0]?.meta?.ok).toBe(false);
    expect(setMarks[1]?.meta?.storage).toBe("memory");
    expect(setMarks[1]?.meta?.ok).toBe(true);

    // Broken localStorage.setItem must only be called once — fallback sticks
    expect(throwingSetItem).toHaveBeenCalledTimes(1);

    // Subsequent reads of the in-memory value also emit storage:'memory'
    storage.getItem("fallback-key");
    const getMarks = marks.filter((m) => m.mark === "persistence_localstorage_get");
    expect(getMarks).toHaveLength(1);
    expect(getMarks[0]?.meta?.storage).toBe("memory");
    expect(getMarks[0]?.meta?.ok).toBe(true);
  });

  it("createSafeJSONStorage.getItem recovers from the backup key when the primary blob is corrupt", async () => {
    const backup = JSON.stringify({ state: { value: 99 }, version: 1 });
    installLocalStorage(
      createStorageMock({
        getItem: (key) => {
          if (key === "recover-key") return "{corrupt";
          if (key === "recover-key.__bak") return backup;
          return null;
        },
      })
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    expect(storage.getItem("recover-key")).toEqual({ state: { value: 99 }, version: 1 });
    const recoveredWarn = warnSpy.mock.calls.find((call) =>
      String(call[0]).includes("recovered from backup")
    );
    expect(recoveredWarn).toBeDefined();
  });

  it("createSafeJSONStorage.setItem writes a backup copy alongside the primary key", async () => {
    const mock = createStorageMock();
    installLocalStorage(mock);

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    storage.setItem("backup-write-key", { state: { value: 5 }, version: 1 });

    expect(mock.getItem("backup-write-key.__bak")).toBe(
      JSON.stringify({ state: { value: 5 }, version: 1 })
    );
  });

  it("createSafeJSONStorage.getItem returns null when both primary and backup are corrupt", async () => {
    installLocalStorage(
      createStorageMock({
        getItem: (key) =>
          key === "both-corrupt" ? "{corrupt" : key === "both-corrupt.__bak" ? "{also-bad" : null,
      })
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    expect(storage.getItem("both-corrupt")).toBeNull();
    const resetWarn = warnSpy.mock.calls.find((call) =>
      String(call[0]).includes("resetting to defaults")
    );
    expect(resetWarn).toBeDefined();
  });

  it("createResilientStorage treats QuotaExceededError as transient and keeps using localStorage", async () => {
    let setCalls = 0;
    const written = new Map<string, string>();
    installLocalStorage(
      createStorageMock({
        setItem: (key, value) => {
          setCalls += 1;
          if (setCalls === 1) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          written.set(key, value);
        },
      })
    );
    const marks = seedPerfMarks();

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    storage.setItem("quota-key-1", { state: { value: 1 }, version: 1 });
    storage.setItem("quota-key-2", { state: { value: 2 }, version: 1 });

    const setMarks = marks.filter((m) => m.mark === "persistence_localstorage_set");
    // Second write must still target localStorage — no permanent memory fallback.
    expect(setMarks[1]?.meta?.storage).toBe("localStorage");
    expect(setMarks[1]?.meta?.ok).toBe(true);
    expect(written.get("quota-key-2")).toBe(JSON.stringify({ state: { value: 2 }, version: 1 }));
  });

  it("does not advance the backup when the primary write hits a quota error", async () => {
    const backend = new Map<string, string>();
    const good = JSON.stringify({ state: { value: 1 }, version: 1 });
    backend.set("stale-key", good);
    backend.set("stale-key.__bak", good);
    installLocalStorage(
      createStorageMock({
        getItem: (key) => backend.get(key) ?? null,
        setItem: (key, value) => {
          if (key === "stale-key") {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          backend.set(key, value);
        },
        removeItem: (key) => {
          backend.delete(key);
        },
      })
    );

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    storage.setItem("stale-key", { state: { value: 2 }, version: 1 });

    // Primary write quota-failed and kept the old value — the backup must NOT
    // advance to the new value, or a later recovery would surface stale state.
    expect(backend.get("stale-key.__bak")).toBe(good);
  });

  it("removeItem clears both the primary key and its backup", async () => {
    const mock = createStorageMock();
    installLocalStorage(mock);

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    storage.setItem("rm-key", { state: { value: 1 }, version: 1 });
    expect(mock.getItem("rm-key")).not.toBeNull();
    expect(mock.getItem("rm-key.__bak")).not.toBeNull();

    storage.removeItem("rm-key");
    expect(mock.getItem("rm-key")).toBeNull();
    expect(mock.getItem("rm-key.__bak")).toBeNull();
  });

  it("notifies exactly once when a permanent structural fallback occurs", async () => {
    const notifySpy = vi.fn();
    installLocalStorage(
      createStorageMock({
        setItem: () => {
          // Plain Error (not a quota DOMException) → permanent fallback.
          throw new Error("SecurityError");
        },
      })
    );

    const { createSafeJSONStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    setPermanentFallbackHandler(notifySpy);
    try {
      const storage = createSafeJSONStorage<{ value: number }>();
      storage.setItem("notify-key-1", { state: { value: 1 }, version: 1 });
      storage.setItem("notify-key-2", { state: { value: 2 }, version: 1 });

      // Dispatch is synchronous (handler-based, not dynamic import) so the
      // per-instance `hasNotifiedPermanentFallback` guard pins the count to
      // exactly 1 regardless of how many failing setItems we issue.
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      setPermanentFallbackHandler(null);
    }
  });

  function installOnceThrowingReadStorage(saved: string): Map<string, string> {
    const backing = new Map<string, string>([["read-fail-key", saved]]);
    let readFailed = false;
    installLocalStorage(
      createStorageMock({
        getItem: (key) => {
          if (!readFailed) {
            readFailed = true;
            throw new Error("SecurityError");
          }
          return backing.get(key) ?? null;
        },
        setItem: (key, value) => {
          backing.set(key, value);
        },
        removeItem: (key) => {
          backing.delete(key);
        },
      })
    );
    return backing;
  }

  it("notifies when a read error forces createSafeJSONStorage into memory-only persistence (#13590)", async () => {
    const saved = JSON.stringify({ state: { value: 1 }, version: 1 });
    const backing = installOnceThrowingReadStorage(saved);
    const notifySpy = vi.fn();

    const { createSafeJSONStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    setPermanentFallbackHandler(notifySpy);
    try {
      const storage = createSafeJSONStorage<{ value: number }>();
      expect(storage.getItem("read-fail-key")).toBeNull();
      expect(notifySpy).toHaveBeenCalledTimes(1);

      storage.setItem("read-fail-key", { state: { value: 2 }, version: 1 });
      storage.setItem("read-fail-key", { state: { value: 3 }, version: 1 });

      expect(storage.getItem("read-fail-key")).toEqual({ state: { value: 3 }, version: 1 });
      expect(backing.get("read-fail-key")).toBe(saved);
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      setPermanentFallbackHandler(null);
    }
  });

  it("notifies when a read error forces createDebouncedSafeJSONStorage into memory-only persistence (#13590)", async () => {
    vi.useFakeTimers();
    const saved = JSON.stringify({ state: { value: 1 }, version: 1 });
    const backing = installOnceThrowingReadStorage(saved);
    const notifySpy = vi.fn();

    const { createDebouncedSafeJSONStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    setPermanentFallbackHandler(notifySpy);
    try {
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);
      expect(storage.getItem("read-fail-key")).toBeNull();

      storage.setItem("read-fail-key", { state: { value: 2 }, version: 1 });
      vi.advanceTimersByTime(300);

      expect(backing.get("read-fail-key")).toBe(saved);
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      setPermanentFallbackHandler(null);
      vi.useRealTimers();
    }
  });

  it("delivers fallback notices raised before any handler was registered, once (#13590)", async () => {
    let readFailed = false;
    installLocalStorage(
      createStorageMock({
        getItem: () => {
          if (!readFailed) {
            readFailed = true;
            throw new Error("SecurityError");
          }
          return null;
        },
        setItem: () => {
          throw new Error("SecurityError");
        },
      })
    );
    const notifySpy = vi.fn();

    const { createSafeJSONStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    try {
      // Stores hydrate at module eval, before notify.ts registers its handler.
      const readFailure = createSafeJSONStorage<{ value: number }>();
      expect(readFailure.getItem("read-fail-key")).toBeNull();
      const writeFailure = createSafeJSONStorage<{ value: number }>();
      writeFailure.setItem("write-fail-key", { state: { value: 1 }, version: 1 });

      setPermanentFallbackHandler(null);
      expect(notifySpy).not.toHaveBeenCalled();

      setPermanentFallbackHandler(notifySpy);
      expect(notifySpy).toHaveBeenCalledTimes(1);

      readFailure.setItem("read-fail-key", { state: { value: 2 }, version: 1 });
      writeFailure.setItem("write-fail-key", { state: { value: 2 }, version: 1 });
      setPermanentFallbackHandler(notifySpy);
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      setPermanentFallbackHandler(null);
    }
  });

  it("preferencesStore clamps a corrupt closed-set field at the current version via merge", async () => {
    installLocalStorage(
      createStorageMock({
        getItem: (key) =>
          key === "daintree-preferences"
            ? JSON.stringify({
                state: {
                  dockDensity: "dense",
                  diffViewType: "side-by-side",
                  skipPushConfirmByWorktreePath: "all",
                },
                version: 9,
              })
            : null,
      })
    );

    const { usePreferencesStore } = await import("../preferencesStore");

    const state = usePreferencesStore.getState();
    expect(state.dockDensity).toBe("normal");
    expect(state.diffViewType).toBe("split");
    expect(state.skipPushConfirmByWorktreePath).toEqual({});
  });

  it("createResilientStorage emits no marks when DAINTREE_PERF_MARKS is absent and capture is disabled", async () => {
    installLocalStorage(createStorageMock());

    const { createSafeJSONStorage } = await import("../persistence/safeStorage");
    const storage = createSafeJSONStorage<{ value: number }>();

    storage.setItem("no-mark-key", { state: { value: 5 }, version: 1 });
    storage.getItem("no-mark-key");

    expect((window as Window & typeof globalThis).__DAINTREE_PERF_MARKS__).toBeUndefined();
  });

  describe("createDebouncedSafeJSONStorage", () => {
    it("coalesces rapid setItem calls into one underlying write per key", async () => {
      const setItem = vi.fn();
      installLocalStorage(
        createStorageMock({
          setItem,
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("k", { state: { value: 1 }, version: 1 });
      storage.setItem("k", { state: { value: 2 }, version: 1 });
      storage.setItem("k", { state: { value: 3 }, version: 1 });

      expect(setItem).toHaveBeenCalledTimes(0);

      vi.advanceTimersByTime(300);

      // One coalesced primary write (the backup write targets the `.__bak` key).
      expect(setItem.mock.calls.filter(([key]) => key === "k")).toHaveLength(1);
      expect(setItem).toHaveBeenCalledWith(
        "k",
        JSON.stringify({ state: { value: 3 }, version: 1 })
      );

      vi.useRealTimers();
    });

    it("removeItem cancels any pending debounced write for the same key", async () => {
      const setItem = vi.fn();
      const removeItem = vi.fn();
      installLocalStorage(
        createStorageMock({
          setItem,
          removeItem,
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("k", { state: { value: 1 }, version: 1 });
      storage.removeItem("k");
      vi.advanceTimersByTime(1000);

      expect(setItem).not.toHaveBeenCalled();
      expect(removeItem).toHaveBeenCalledWith("k");

      vi.useRealTimers();
    });

    it("getItem flushes any pending write so reads-after-writes are coherent", async () => {
      const backing = new Map<string, string>();
      const setItem = vi.fn((key: string, value: string) => {
        backing.set(key, value);
      });
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem,
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("k", { state: { value: 42 }, version: 1 });
      // No timer advance — getItem must flush.
      const result = storage.getItem("k");

      // One coalesced primary write (the backup write targets the `.__bak` key).
      expect(setItem.mock.calls.filter(([key]) => key === "k")).toHaveLength(1);
      expect(result).toEqual({ state: { value: 42 }, version: 1 });

      vi.useRealTimers();
    });

    it("debounce timers are scoped per key (independent flush windows)", async () => {
      const setItem = vi.fn();
      installLocalStorage(
        createStorageMock({
          setItem,
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("a", { state: { value: 1 }, version: 1 });
      vi.advanceTimersByTime(150);
      storage.setItem("b", { state: { value: 2 }, version: 1 });
      vi.advanceTimersByTime(150);

      // 'a' has flushed; 'b' has 150ms remaining (count primary writes only —
      // each durable flush also writes a `.__bak` backup copy).
      expect(setItem.mock.calls.filter(([key]) => key === "a")).toHaveLength(1);
      expect(setItem.mock.calls.filter(([key]) => key === "b")).toHaveLength(0);
      expect(setItem).toHaveBeenCalledWith("a", expect.any(String));

      vi.advanceTimersByTime(150);
      expect(setItem.mock.calls.filter(([key]) => key === "b")).toHaveLength(1);
      expect(setItem).toHaveBeenCalledWith("b", expect.any(String));

      vi.useRealTimers();
    });

    it("writes a backup copy alongside the primary key after a durable flush", async () => {
      const backing = new Map<string, string>();
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            backing.set(key, value);
          },
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("backup-key", { state: { value: 5 }, version: 1 });
      vi.advanceTimersByTime(300);

      expect(backing.get("backup-key.__bak")).toBe(
        JSON.stringify({ state: { value: 5 }, version: 1 })
      );

      vi.useRealTimers();
    });

    it("does not advance the backup when the primary flush hits a quota error", async () => {
      const backing = new Map<string, string>();
      const good = JSON.stringify({ state: { value: 1 }, version: 1 });
      backing.set("stale-key", good);
      backing.set("stale-key.__bak", good);
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            // Quota only on the primary key — let backup writes through so the
            // assertion proves the backup was never *attempted*, not just blocked.
            if (key === "stale-key") {
              throw new DOMException("Quota exceeded", "QuotaExceededError");
            }
            backing.set(key, value);
          },
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("stale-key", { state: { value: 2 }, version: 1 });
      vi.advanceTimersByTime(300);

      // Primary write failed → backup must keep the previous good value.
      expect(backing.get("stale-key.__bak")).toBe(good);

      vi.useRealTimers();
    });

    it("getItem recovers from the backup key when the primary blob is corrupt", async () => {
      const backup = JSON.stringify({ state: { value: 9 }, version: 1 });
      installLocalStorage(
        createStorageMock({
          getItem: (key) => {
            if (key === "recover-key") return "{corrupt";
            if (key === "recover-key.__bak") return backup;
            return null;
          },
        })
      );
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      const result = storage.getItem("recover-key");

      expect(result).toEqual({ state: { value: 9 }, version: 1 });
      expect(warnSpy).toHaveBeenCalledWith(
        "[safeStorage] corrupt persisted state, recovered from backup",
        expect.objectContaining({ key: "recover-key" })
      );
    });

    it("removeItem clears both the primary key and its backup", async () => {
      const backing = new Map<string, string>();
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            backing.set(key, value);
          },
          removeItem: (key) => {
            backing.delete(key);
          },
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("rm-key", { state: { value: 1 }, version: 1 });
      vi.advanceTimersByTime(300);
      expect(backing.get("rm-key.__bak")).not.toBeUndefined();

      storage.removeItem("rm-key");

      expect(backing.get("rm-key")).toBeUndefined();
      expect(backing.get("rm-key.__bak")).toBeUndefined();

      vi.useRealTimers();
    });

    it("skips an identical snapshot after it has already flushed (#13601)", async () => {
      const backing = new Map<string, string>();
      const setItem = vi.fn((key: string, value: string) => {
        backing.set(key, value);
      });
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem,
        })
      );
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

        for (let i = 0; i < 5; i += 1) {
          storage.setItem("k", { state: { value: 1 }, version: 1 });
          vi.advanceTimersByTime(300);
        }
        // One primary + one backup, matching the plain adapter.
        expect(setItem).toHaveBeenCalledTimes(2);

        // A changed snapshot still lands, and so does a later revert.
        storage.setItem("k", { state: { value: 2 }, version: 1 });
        vi.advanceTimersByTime(300);
        storage.setItem("k", { state: { value: 1 }, version: 1 });
        vi.advanceTimersByTime(300);
        expect(setItem.mock.calls.filter(([key]) => key === "k")).toHaveLength(3);
        expect(backing.get("k")).toBe(JSON.stringify({ state: { value: 1 }, version: 1 }));
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries an identical snapshot after a quota failure (#13601)", async () => {
      const backing = new Map<string, string>();
      let quota = true;
      const setItem = vi.fn((key: string, value: string) => {
        if (key === "q" && quota) throw new DOMException("Quota exceeded", "QuotaExceededError");
        backing.set(key, value);
      });
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem,
        })
      );
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

        storage.setItem("q", { state: { value: 1 }, version: 1 });
        vi.advanceTimersByTime(300);
        expect(backing.get("q")).toBeUndefined();

        quota = false;
        storage.setItem("q", { state: { value: 1 }, version: 1 });
        vi.advanceTimersByTime(300);
        expect(backing.get("q")).toBe(JSON.stringify({ state: { value: 1 }, version: 1 }));
        expect(backing.get("q.__bak")).toBe(backing.get("q"));
      } finally {
        vi.useRealTimers();
      }
    });

    it("rewrites an identical snapshot after removeItem clears the key (#13601)", async () => {
      const backing = new Map<string, string>();
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            backing.set(key, value);
          },
          removeItem: (key) => {
            backing.delete(key);
          },
        })
      );
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);
        const snapshot = { state: { value: 1 }, version: 1 };

        storage.setItem("r", snapshot);
        vi.advanceTimersByTime(300);
        storage.removeItem("r");
        storage.setItem("r", snapshot);
        vi.advanceTimersByTime(300);

        expect(backing.get("r")).toBe(JSON.stringify(snapshot));
        expect(backing.get("r.__bak")).toBe(JSON.stringify(snapshot));
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not land a superseded pending value when the queue reverts to the flushed snapshot (#13601)", async () => {
      const backing = new Map<string, string>();
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            backing.set(key, value);
          },
        })
      );
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);
        const a = { state: { value: 1 }, version: 1 };

        storage.setItem("p", a);
        vi.advanceTimersByTime(300);
        storage.setItem("p", { state: { value: 2 }, version: 1 });
        storage.setItem("p", a);
        vi.advanceTimersByTime(300);

        expect(backing.get("p")).toBe(JSON.stringify(a));
      } finally {
        vi.useRealTimers();
      }
    });

    it("a read-triggered flush disarms its timer so a later enqueue keeps its own window (#13601)", async () => {
      const setItem = vi.fn();
      installLocalStorage(createStorageMock({ setItem }));
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

        storage.setItem("t", { state: { value: 1 }, version: 1 });
        vi.advanceTimersByTime(200);
        void storage.getItem("t");
        storage.setItem("t", { state: { value: 2 }, version: 1 });
        // Past the first enqueue's deadline, inside the second's.
        vi.advanceTimersByTime(150);
        expect(setItem.mock.calls.filter(([key]) => key === "t")).toHaveLength(1);

        vi.advanceTimersByTime(150);
        expect(setItem.mock.calls.filter(([key]) => key === "t")).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("mergeOnWrite keeps flushing until a repeated snapshot reaches a fixed point (#13601)", async () => {
      const backing = new Map<string, string>();
      installLocalStorage({
        getItem: (key) => backing.get(key) ?? null,
        setItem: (key, value) => {
          backing.set(key, value);
        },
        removeItem: (key) => {
          backing.delete(key);
        },
      });
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");

        type Order = { order: string };
        const mergeOrder: PersistWriteMerge<Order> = ({ baseline, onDisk, incoming }) => {
          if (!onDisk) return incoming;
          if (baseline && baseline.version !== incoming.version) {
            return { version: incoming.version, state: onDisk.state };
          }
          return incoming;
        };
        const KEY = "merge-debounced-fixed-point";
        backing.set(KEY, JSON.stringify({ state: { order: "old" }, version: 1 }));

        const view = createDebouncedSafeJSONStorage<Order>(300, { mergeOnWrite: mergeOrder });
        void view.getItem(KEY);
        view.setItem(KEY, { state: { order: "mine" }, version: 2 });
        vi.advanceTimersByTime(300);
        expect(JSON.parse(backing.get(KEY)!).state.order).toBe("old");
        view.setItem(KEY, { state: { order: "mine" }, version: 2 });
        vi.advanceTimersByTime(300);
        expect(JSON.parse(backing.get(KEY)!).state.order).toBe("mine");
      } finally {
        vi.useRealTimers();
      }
    });

    it("repopulates the memory fallback with a snapshot it last wrote durably (#13601)", async () => {
      const backing = new Map<string, string>();
      let readsThrow = false;
      installLocalStorage(
        createStorageMock({
          getItem: (key) => {
            if (readsThrow) throw new Error("storage gone");
            return backing.get(key) ?? null;
          },
          setItem: (key, value) => {
            backing.set(key, value);
          },
        })
      );
      vi.useFakeTimers();
      const { createDebouncedSafeJSONStorage, setPermanentFallbackHandler } =
        await import("../persistence/safeStorage");
      setPermanentFallbackHandler(() => {});
      try {
        const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);
        const snapshot = { state: { value: 1 }, version: 1 };

        storage.setItem("m", snapshot);
        vi.advanceTimersByTime(300);
        readsThrow = true;
        expect(storage.getItem("other")).toBeNull(); // forces the memory fallback

        storage.setItem("m", snapshot);
        vi.advanceTimersByTime(300);
        expect(storage.getItem("m")).toEqual(snapshot);
      } finally {
        setPermanentFallbackHandler(null);
        vi.useRealTimers();
      }
    });

    describe("mergeOnWrite edges (#13601)", () => {
      type Sessions = { sessions: Record<string, { v: string }> };
      const KEY = "merge-debounced-edges";
      const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });

      async function setup(primaryQuota: () => boolean) {
        const backing = new Map<string, string>();
        installLocalStorage({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            if (key === KEY && primaryQuota()) {
              throw new DOMException("Quota exceeded", "QuotaExceededError");
            }
            backing.set(key, value);
          },
          removeItem: (key) => {
            backing.delete(key);
          },
        });
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");
        const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
          if (!onDisk) return incoming;
          return {
            version: incoming.version,
            state: {
              sessions: mergeRecordByWriterDelta(
                baseline?.state.sessions ?? {},
                incoming.state.sessions,
                onDisk.state.sessions ?? {}
              ),
            },
          };
        };
        const view = createDebouncedSafeJSONStorage<Sessions>(300, {
          mergeOnWrite: mergeSessions,
        });
        const diskSessions = () => {
          const parsed: { state: Sessions } | null = JSON.parse(backing.get(KEY) ?? "null");
          return parsed?.state.sessions;
        };
        const flushOnce = (sessions: Sessions["sessions"]) => {
          view.setItem(KEY, val(sessions));
          vi.advanceTimersByTime(300);
        };
        return { backing, view, diskSessions, flushOnce };
      }

      it("keeps the baseline across a quota failure so the retried deletion still applies", async () => {
        vi.useFakeTimers();
        try {
          let quota = false;
          const { backing, view, diskSessions, flushOnce } = await setup(() => quota);
          backing.set(KEY, JSON.stringify(val({ a: { v: "a" } })));
          void view.getItem(KEY); // baseline { a }

          quota = true;
          flushOnce({});
          expect(diskSessions()).toEqual({ a: { v: "a" } });

          quota = false;
          backing.set(KEY, JSON.stringify(val({ a: { v: "a" }, b: { v: "b" } })));
          flushOnce({});
          expect(diskSessions()).toEqual({ b: { v: "b" } });
          expect(backing.get(`${KEY}.__bak`)).toBe(backing.get(KEY));
        } finally {
          vi.useRealTimers();
        }
      });

      it("a read resets the fixed point so the next flush merges against the new baseline", async () => {
        vi.useFakeTimers();
        try {
          const { backing, view, diskSessions, flushOnce } = await setup(() => false);
          void view.getItem(KEY);
          flushOnce({ a: { v: "a" } });
          backing.set(KEY, JSON.stringify(val({ a: { v: "a" }, b: { v: "b" } })));
          for (let i = 0; i < 4; i += 1) flushOnce({ a: { v: "a" } });
          expect(diskSessions()).toEqual({ a: { v: "a" }, b: { v: "b" } });

          // Hydrating takes `b` into the baseline; an unchanged snapshot without
          // it is now a deletion of `b` and must not be skipped as settled.
          void view.getItem(KEY);
          flushOnce({ a: { v: "a" } });
          expect(diskSessions()).toEqual({ a: { v: "a" } });
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("mergeOnWrite settles repeated flushes yet still reconciles sibling writes and deletions (#13601)", async () => {
      const backing = new Map<string, string>();
      let primaryWrites = 0;
      installLocalStorage({
        getItem: (key) => backing.get(key) ?? null,
        setItem: (key, value) => {
          if (!key.endsWith(".__bak")) primaryWrites += 1;
          backing.set(key, value);
        },
        removeItem: (key) => {
          backing.delete(key);
        },
      });
      vi.useFakeTimers();
      try {
        const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
        const { mergeRecordByWriterDelta } = await import("../persistence/persistWriteMerge");

        type Sessions = { sessions: Record<string, { v: string }> };
        const mergeSessions: PersistWriteMerge<Sessions> = ({ baseline, onDisk, incoming }) => {
          if (!onDisk) return incoming;
          return {
            version: incoming.version,
            state: {
              sessions: mergeRecordByWriterDelta(
                baseline?.state.sessions ?? {},
                incoming.state.sessions,
                onDisk.state.sessions ?? {}
              ),
            },
          };
        };
        const KEY = "merge-debounced-settle";
        const val = (sessions: Sessions["sessions"]) => ({ state: { sessions }, version: 1 });
        const diskSessions = () => {
          const parsed: { state: Sessions } | null = JSON.parse(backing.get(KEY) ?? "null");
          return parsed?.state.sessions;
        };
        const flushOnce = (sessions: Sessions["sessions"]) => {
          viewA.setItem(KEY, val(sessions));
          vi.advanceTimersByTime(300);
        };

        const viewA = createDebouncedSafeJSONStorage<Sessions>(300, {
          mergeOnWrite: mergeSessions,
        });
        void viewA.getItem(KEY);
        for (let i = 0; i < 6; i += 1) flushOnce({ a: { v: "a" } });
        // Same fixed-point schedule as the plain adapter: the first write, one
        // more that reorders keys, one that proves the fixed point, then skips.
        expect(primaryWrites).toBe(3);

        // A sibling adds `b`: the unchanged snapshot must merge and keep it.
        backing.set(KEY, JSON.stringify(val({ a: { v: "a" }, b: { v: "b" } })));
        flushOnce({ a: { v: "a" } });
        expect(primaryWrites).toBe(4);
        expect(diskSessions()).toEqual({ a: { v: "a" }, b: { v: "b" } });

        // A sibling deletes `a`: the unchanged snapshot must not resurrect it.
        backing.set(KEY, JSON.stringify(val({ b: { v: "b" } })));
        flushOnce({ a: { v: "a" } });
        expect(diskSessions()).toEqual({ b: { v: "b" } });

        // Settled again, a lost backup defeats the skip and is repaired.
        for (let i = 0; i < 4; i += 1) flushOnce({ a: { v: "a" } });
        const settled = primaryWrites;
        flushOnce({ a: { v: "a" } });
        expect(primaryWrites).toBe(settled);
        backing.delete(`${KEY}.__bak`);
        flushOnce({ a: { v: "a" } });
        expect(primaryWrites).toBe(settled + 1);
        expect(backing.get(`${KEY}.__bak`)).toBe(backing.get(KEY));
      } finally {
        vi.useRealTimers();
      }
    });

    it("writes the backup on a getItem-triggered flush, not just the timer path", async () => {
      const backing = new Map<string, string>();
      installLocalStorage(
        createStorageMock({
          getItem: (key) => backing.get(key) ?? null,
          setItem: (key, value) => {
            backing.set(key, value);
          },
        })
      );
      vi.useFakeTimers();

      const { createDebouncedSafeJSONStorage } = await import("../persistence/safeStorage");
      const storage = createDebouncedSafeJSONStorage<{ value: number }>(300);

      storage.setItem("flush-read-key", { state: { value: 3 }, version: 1 });
      // No timer advance — the read forces a synchronous flush, which must also
      // advance the backup just like the timer-driven flush does.
      storage.getItem("flush-read-key");

      expect(backing.get("flush-read-key.__bak")).toBe(
        JSON.stringify({ state: { value: 3 }, version: 1 })
      );

      vi.useRealTimers();
    });
  });
});

describe("createSafeStringStorage", () => {
  const quotaError = () => new DOMException("The quota has been exceeded.", "QuotaExceededError");

  it("treats a non-native thenable as unavailable on synchronous reads", async () => {
    const promise = Promise.resolve("async");
    const thenable = { then: promise.then.bind(promise) };
    installLocalStorage({ ...createStorageMock(), getItem: () => thenable });
    const { createSafeStringStorage, createSafeJSONStorage, readLocalStorageItemSafely } =
      await import("../persistence/safeStorage");

    expect(readLocalStorageItemSafely("plain")).toBeNull();
    expect(createSafeStringStorage().getItem("plain")).toBeNull();
    expect(createSafeJSONStorage().getItem("json")).toBeNull();
  });

  it("stores the string as given, with no envelope or backup", async () => {
    const mock = createStorageMock();
    installLocalStorage(mock);
    const { createSafeStringStorage } = await import("../persistence/safeStorage");
    const storage = createSafeStringStorage();

    expect(storage.setItem("plain-key", "[1,2]")).toBe("durable");
    expect(mock.getItem("plain-key")).toBe("[1,2]");
    expect(mock.getItem("plain-key.__bak")).toBeNull();
    expect(storage.getItem("plain-key")).toBe("[1,2]");

    storage.removeItem("plain-key");
    expect(storage.getItem("plain-key")).toBeNull();
  });

  it("skips a write the quota refuses, keeps what was stored, retries storage on the next, and raises no notice", async () => {
    const notifySpy = vi.fn();
    const backing = new Map([["quota-key", "old"]]);
    let full = true;
    const setItem = vi.fn((key: string, value: string) => {
      if (full) throw quotaError();
      backing.set(key, value);
    });
    installLocalStorage(createStorageMock({ getItem: (key) => backing.get(key) ?? null, setItem }));
    const { createSafeStringStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    setPermanentFallbackHandler(notifySpy);
    try {
      const storage = createSafeStringStorage();

      expect(storage.setItem("quota-key", "big")).toBe("quota");
      expect(storage.getItem("quota-key")).toBe("old");

      full = false;
      expect(storage.setItem("quota-key", "small")).toBe("durable");
      expect(storage.getItem("quota-key")).toBe("small");
      expect(backing.get("quota-key")).toBe("small");
      expect(setItem).toHaveBeenCalledTimes(2);
      expect(notifySpy).not.toHaveBeenCalled();
    } finally {
      setPermanentFallbackHandler(null);
    }
  });

  it("moves to memory for good after a structural write failure, with one notice", async () => {
    const notifySpy = vi.fn();
    const setItem = vi.fn(() => {
      throw new Error("SecurityError");
    });
    installLocalStorage(createStorageMock({ setItem }));
    const { createSafeStringStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    setPermanentFallbackHandler(notifySpy);
    try {
      const storage = createSafeStringStorage();

      expect(storage.setItem("broken-key", "first")).toBe("memory");
      expect(storage.setItem("broken-key", "second")).toBe("memory");

      expect(storage.getItem("broken-key")).toBe("second");
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      setPermanentFallbackHandler(null);
    }
  });

  it("reads as absent and raises the notice when the read itself throws", async () => {
    const notifySpy = vi.fn();
    installLocalStorage(
      createStorageMock({
        getItem: () => {
          throw new Error("SecurityError");
        },
      })
    );
    const { createSafeStringStorage, setPermanentFallbackHandler } =
      await import("../persistence/safeStorage");
    setPermanentFallbackHandler(notifySpy);
    try {
      const storage = createSafeStringStorage();

      expect(storage.getItem("denied-key")).toBeNull();
      expect(storage.getItem("denied-key")).toBeNull();
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      setPermanentFallbackHandler(null);
    }
  });
});
