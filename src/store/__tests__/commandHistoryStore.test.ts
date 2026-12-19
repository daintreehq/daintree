// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCommandHistoryStore, type PromptHistoryEntry } from "../commandHistoryStore";

describe("commandHistoryStore", () => {
  beforeEach(() => {
    useCommandHistoryStore.setState({ history: {} });
  });

  it("records a prompt for a project", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "fix the bug", "claude");
    const entries = useCommandHistoryStore.getState().getProjectHistory("proj1");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.prompt).toBe("fix the bug");
    expect(entries[0]!.agentId).toBe("claude");
    expect(entries[0]!.addedAt).toBeGreaterThan(0);
  });

  it("ignores blank prompts", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "   ", null);
    const entries = useCommandHistoryStore.getState().getProjectHistory("proj1");
    expect(entries).toHaveLength(0);
  });

  it("deduplicates by prompt text, keeping most recent first", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "hello", null);
    store.recordPrompt("proj1", "world", null);
    store.recordPrompt("proj1", "hello", null);
    const entries = useCommandHistoryStore.getState().getProjectHistory("proj1");
    expect(entries).toHaveLength(2);
    expect(entries[0]!.prompt).toBe("hello");
    expect(entries[1]!.prompt).toBe("world");
  });

  it("caps entries at 100 per project", () => {
    const store = useCommandHistoryStore.getState();
    for (let i = 0; i < 110; i++) {
      store.recordPrompt("proj1", `command ${i}`, null);
    }
    const entries = useCommandHistoryStore.getState().getProjectHistory("proj1");
    expect(entries).toHaveLength(100);
    expect(entries[0]!.prompt).toBe("command 109");
  });

  it("scopes history by project", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "cmd-a", null);
    store.recordPrompt("proj2", "cmd-b", null);
    expect(useCommandHistoryStore.getState().getProjectHistory("proj1")).toHaveLength(1);
    expect(useCommandHistoryStore.getState().getProjectHistory("proj2")).toHaveLength(1);
    expect(useCommandHistoryStore.getState().getProjectHistory("proj1")[0]!.prompt).toBe("cmd-a");
  });

  it("returns empty array for undefined projectId", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "something", null);
    expect(useCommandHistoryStore.getState().getProjectHistory(undefined)).toHaveLength(0);
  });

  it("returns global history as deduplicated union of all projects", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "shared", null);
    store.recordPrompt("proj2", "unique", null);
    store.recordPrompt("proj2", "shared", null);
    const global = useCommandHistoryStore.getState().getGlobalHistory();
    expect(global).toHaveLength(2);
    expect(global[0]!.prompt).toBe("shared");
    expect(global[1]!.prompt).toBe("unique");
  });

  it("removes project history", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "keep", null);
    store.recordPrompt("proj2", "remove", null);
    store.removeProjectHistory("proj2");
    expect(useCommandHistoryStore.getState().getProjectHistory("proj2")).toHaveLength(0);
    expect(useCommandHistoryStore.getState().getProjectHistory("proj1")).toHaveLength(1);
  });

  it("trims whitespace from prompts", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "  spaced  ", null);
    const entries = useCommandHistoryStore.getState().getProjectHistory("proj1");
    expect(entries[0]!.prompt).toBe("spaced");
  });

  it("stores agentId as null when not provided", () => {
    const store = useCommandHistoryStore.getState();
    store.recordPrompt("proj1", "test", undefined);
    const entries = useCommandHistoryStore.getState().getProjectHistory("proj1");
    expect(entries[0]!.agentId).toBeNull();
  });
});

describe("commandHistoryStore persistence migration", () => {
  const STORAGE_KEY = "daintree-command-history";
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage"
  );

  function installLocalStorage(initial: Record<string, string>): Map<string, string> {
    const backing = new Map<string, string>(Object.entries(initial));
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => {
          backing.set(key, value);
        },
        removeItem: (key: string) => {
          backing.delete(key);
        },
      },
      configurable: true,
      writable: true,
    });
    return backing;
  }

  function restoreLocalStorage(): void {
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
      return;
    }
    delete (globalThis as Partial<typeof globalThis>).localStorage;
  }

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    restoreLocalStorage();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("rehydrates a legacy unversioned blob without discarding history", async () => {
    const legacyBlob = JSON.stringify({
      state: {
        history: {
          proj1: [
            {
              id: "legacy-1",
              prompt: "legacy prompt",
              agentId: "claude",
              addedAt: 1_700_000_000_000,
            },
          ],
        },
      },
    });
    installLocalStorage({ [STORAGE_KEY]: legacyBlob });

    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");

    const entries = store.getState().getProjectHistory("proj1");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.prompt).toBe("legacy prompt");
    expect(entries[0]!.agentId).toBe("claude");
  });

  it("writes version: 0 on the next persist after rehydration", async () => {
    const legacyBlob = JSON.stringify({
      state: {
        history: {
          proj1: [{ id: "legacy-1", prompt: "old", agentId: null, addedAt: 1_700_000_000_000 }],
        },
      },
    });
    const backing = installLocalStorage({ [STORAGE_KEY]: legacyBlob });

    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj1", "new", null);

    const written = backing.get(STORAGE_KEY);
    expect(written).toBeDefined();
    const parsed = JSON.parse(written!) as {
      version: number;
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    expect(parsed.version).toBe(0);
    expect(parsed.state.history["proj1"]!.some((e) => e.prompt === "old")).toBe(true);
    expect(parsed.state.history["proj1"]!.some((e) => e.prompt === "new")).toBe(true);
  });

  it("a fresh view (null baseline) does not clobber a sibling's project bucket (#11351)", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    // Store hydrated from empty (baseline null); a sibling then writes project B.
    backing.set(
      STORAGE_KEY,
      JSON.stringify({
        version: 0,
        state: {
          history: {
            "proj-b": [{ id: "b-1", prompt: "sibling", agentId: "claude", addedAt: 1 }],
          },
        },
      })
    );

    // This view's first write records project A — its default empty map must not
    // clobber the sibling's bucket.
    store.getState().recordPrompt("proj-a", "hello", "claude");

    const written = JSON.parse(backing.get(STORAGE_KEY)!) as {
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    expect(Object.keys(written.state.history).sort()).toEqual(["proj-a", "proj-b"]);
    expect(written.state.history["proj-b"]).toEqual([
      { id: "b-1", prompt: "sibling", agentId: "claude", addedAt: 1 },
    ]);
  });

  it("does not drop another project's history a sibling view recorded (#11351)", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");

    // This view records project A's prompt to the shared partition.
    store.getState().recordPrompt("proj-a", "hello", "claude");

    // A sibling view (project B) records its own history directly to the shared blob.
    const disk = JSON.parse(backing.get(STORAGE_KEY)!) as {
      version: number;
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    disk.state.history["proj-b"] = [
      { id: "b-1", prompt: "sibling", agentId: "claude", addedAt: 1 },
    ];
    backing.set(STORAGE_KEY, JSON.stringify(disk));

    // This stale view — which never learned about B — records another prompt for A.
    store.getState().recordPrompt("proj-a", "world", "claude");

    const written = JSON.parse(backing.get(STORAGE_KEY)!) as {
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    expect(Object.keys(written.state.history).sort()).toEqual(["proj-a", "proj-b"]);
    expect(written.state.history["proj-a"]!.map((e) => e.prompt)).toEqual(["world", "hello"]);
    expect(written.state.history["proj-b"]).toEqual([
      { id: "b-1", prompt: "sibling", agentId: "claude", addedAt: 1 },
    ]);
  });

  it("keeps a sibling's prompts in a bucket both record into, as Canopy and the project's view do", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "hello", "claude");

    // Canopy's window records a reply to one of the project's runs meanwhile.
    const disk = JSON.parse(backing.get(STORAGE_KEY)!) as {
      version: number;
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    disk.state.history["proj-a"] = [
      { id: "canopy-1", prompt: "from canopy", agentId: "claude", addedAt: Date.now() + 1 },
      ...disk.state.history["proj-a"]!,
    ];
    backing.set(STORAGE_KEY, JSON.stringify(disk));

    // This view never saw it, and records into the same bucket.
    store.getState().recordPrompt("proj-a", "world", "claude");

    const written = JSON.parse(backing.get(STORAGE_KEY)!) as {
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    expect(written.state.history["proj-a"]!.map((e) => e.prompt).sort()).toEqual([
      "from canopy",
      "hello",
      "world",
    ]);
  });

  it("keeps one entry for a prompt sent again, the newest, as recording does", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "hello", "claude");
    // Canopy's window, meanwhile: the same text broadcast to an armed set.
    const disk = JSON.parse(backing.get(STORAGE_KEY)!) as {
      version: number;
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    disk.state.history["proj-a"] = [
      { id: "fleet-1", prompt: "hello", agentId: "claude", addedAt: 1, armedIds: ["t1", "t2"] },
      ...disk.state.history["proj-a"]!,
    ];
    backing.set(STORAGE_KEY, JSON.stringify(disk));

    // Sent again plainly, it replaces every older entry for that text.
    store.getState().recordPrompt("proj-a", "hello", "claude");
    const newest = store.getState().getProjectHistory("proj-a")[0]!;

    const written = JSON.parse(backing.get(STORAGE_KEY)!) as {
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    expect(written.state.history["proj-a"]!.map((e) => e.id)).toEqual([newest.id]);
  });

  type Persisted = { version: number; state: { history: Record<string, PromptHistoryEntry[]> } };

  /** A sibling view's write: an entry added to the stored bucket, and its storage event. */
  function siblingRecords(backing: Map<string, string>, entry: PromptHistoryEntry): void {
    const disk = JSON.parse(backing.get(STORAGE_KEY)!) as Persisted;
    disk.state.history["proj-a"] = [entry, ...(disk.state.history["proj-a"] ?? [])];
    backing.set(STORAGE_KEY, JSON.stringify(disk));
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
  }

  it("shows a prompt a sibling view recorded once its write arrives (#18419)", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "fix the login redirect", "claude");

    siblingRecords(backing, {
      id: "canopy-1",
      prompt: "Please fix the login redirect before lunch",
      agentId: "claude",
      addedAt: Date.now() + 1,
    });

    expect(
      store
        .getState()
        .getProjectHistory("proj-a")
        .map((e) => e.prompt)
    ).toEqual(["Please fix the login redirect before lunch", "fix the login redirect"]);
  });

  it("ignores a write to another key, its backup's included", async () => {
    installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "hello", "claude");
    const rehydrate = vi.spyOn(store.persist, "rehydrate");

    window.dispatchEvent(new StorageEvent("storage", { key: "daintree-something-else" }));
    window.dispatchEvent(new StorageEvent("storage", { key: `${STORAGE_KEY}.__bak` }));

    expect(rehydrate).not.toHaveBeenCalled();
  });

  const prompts = (store: {
    getState: () => { getProjectHistory: (id: string) => PromptHistoryEntry[] };
  }) =>
    store
      .getState()
      .getProjectHistory("proj-a")
      .map((e) => e.prompt);
  const stored = (backing: Map<string, string>) =>
    (JSON.parse(backing.get(STORAGE_KEY)!) as Persisted).state.history["proj-a"]!.map(
      (e) => e.prompt
    );

  it("puts back a prompt whose write hit the quota when a sibling's write arrives, and writes it again", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "first", "claude", undefined, 1_000);

    const setItem = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    store.getState().recordPrompt("proj-a", "unsaved", "claude", undefined, 3_000);
    globalThis.localStorage.setItem = setItem;
    expect(stored(backing)).toEqual(["first"]);

    siblingRecords(backing, {
      id: "sibling-1",
      prompt: "from a sibling",
      agentId: "claude",
      addedAt: 2_000,
    });

    expect(prompts(store)).toEqual(["unsaved", "from a sibling", "first"]);
    expect(stored(backing)).toEqual(["unsaved", "from a sibling", "first"]);
  });

  it("puts back a prompt a sibling's write left out, as one merged from an older copy does", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "mine", "claude", undefined, 1_000);

    // The sibling's write lands over a copy of storage from before this view's.
    backing.set(
      STORAGE_KEY,
      JSON.stringify({ version: 0, state: { history: { "proj-a": [] } } } satisfies Persisted)
    );
    siblingRecords(backing, { id: "sibling-1", prompt: "theirs", agentId: null, addedAt: 2_000 });

    expect(prompts(store)).toEqual(["theirs", "mine"]);
    expect(stored(backing)).toEqual(["theirs", "mine"]);
  });

  it("keeps one entry, the sibling's, for a prompt the sibling sent again since", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "same words", "claude", undefined, 1_000);
    const disk = JSON.parse(backing.get(STORAGE_KEY)!) as Persisted;
    disk.state.history["proj-a"] = [];
    backing.set(STORAGE_KEY, JSON.stringify(disk));

    siblingRecords(backing, {
      id: "sibling-1",
      prompt: "same words",
      agentId: "claude",
      addedAt: 2_000,
    });

    expect(
      store
        .getState()
        .getProjectHistory("proj-a")
        .map((e) => e.id)
    ).toEqual(["sibling-1"]);
  });

  it("takes up a sibling's write when the view is brought back from the cache", async () => {
    const backing = installLocalStorage({});
    let warmActivated: (() => void) | undefined;
    Object.assign(window, {
      electron: {
        app: {
          onViewWarmActivated: (callback: () => void) => {
            warmActivated = callback;
            return () => {};
          },
        },
      },
    });
    try {
      const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
      store.getState().recordPrompt("proj-a", "mine", "claude", undefined, 1_000);
      const disk = JSON.parse(backing.get(STORAGE_KEY)!) as Persisted;
      disk.state.history["proj-a"] = [
        { id: "sibling-1", prompt: "theirs", agentId: null, addedAt: 2_000 },
        ...disk.state.history["proj-a"]!,
      ];
      backing.set(STORAGE_KEY, JSON.stringify(disk));
      expect(prompts(store)).toEqual(["mine"]);

      warmActivated!();

      expect(prompts(store)).toEqual(["theirs", "mine"]);
    } finally {
      Reflect.deleteProperty(window, "electron");
    }
  });

  it("keeps a repeat sent since above a late note of the same prompt", async () => {
    installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "Q", "claude", undefined, 2_000);
    store.getState().recordPrompt("proj-a", "P", "claude", undefined, 3_000);
    const repeat = store.getState().getProjectHistory("proj-a")[0]!.id;

    // The first P's slow agent takes it only now.
    store.getState().recordPrompt("proj-a", "P", "claude", undefined, 1_000);

    expect(
      store
        .getState()
        .getProjectHistory("proj-a")
        .map((e) => e.id)[0]
    ).toBe(repeat);
    expect(prompts(store)).toEqual(["P", "Q"]);
  });

  it("replaces a fleet entry only with one sent to the same armed set, and every entry with a plain one", async () => {
    installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    const record = (armedIds: string[] | undefined, at: number) =>
      store.getState().recordPrompt("proj-a", "P", "claude", armedIds && { armedIds }, at);
    const armedSets = () =>
      store
        .getState()
        .getProjectHistory("proj-a")
        .map((e) => e.armedIds?.join(",") ?? "plain");

    record(["t1", "t2"], 1_000);
    record(["t3"], 2_000);
    expect(armedSets()).toEqual(["t3", "t1,t2"]);
    record(["t1", "t2"], 3_000);
    expect(armedSets()).toEqual(["t1,t2", "t3"]);
    record(undefined, 4_000);
    expect(armedSets()).toEqual(["plain"]);
  });

  it("files a prompt noted after a later one below it", async () => {
    installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");
    store.getState().recordPrompt("proj-a", "later", "claude", undefined, 2_000);
    store.getState().recordPrompt("proj-a", "earlier", "claude", undefined, 1_000);

    expect(prompts(store)).toEqual(["later", "earlier"]);
  });

  it("does not resurrect a project's history this view removed (#11351)", async () => {
    const backing = installLocalStorage({});
    const { useCommandHistoryStore: store } = await import("../commandHistoryStore");

    store.getState().recordPrompt("proj-a", "hello", "claude");

    const disk = JSON.parse(backing.get(STORAGE_KEY)!) as {
      version: number;
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    disk.state.history["proj-b"] = [
      { id: "b-1", prompt: "sibling", agentId: "claude", addedAt: 1 },
    ];
    backing.set(STORAGE_KEY, JSON.stringify(disk));

    // Removing this view's own project must not resurrect it, and must keep B.
    store.getState().removeProjectHistory("proj-a");

    const written = JSON.parse(backing.get(STORAGE_KEY)!) as {
      state: { history: Record<string, PromptHistoryEntry[]> };
    };
    expect(written.state.history["proj-a"]).toBeUndefined();
    expect(written.state.history["proj-b"]).toEqual([
      { id: "b-1", prompt: "sibling", agentId: "claude", addedAt: 1 },
    ]);
  });
});
