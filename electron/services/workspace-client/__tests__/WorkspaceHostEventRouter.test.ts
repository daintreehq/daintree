import path from "node:path";
import { setWindowRegistry } from "../../../window/windowRef.js";
import type { WindowRegistry } from "../../../window/WindowRegistry.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceHostEventRouter } from "../WorkspaceHostEventRouter.js";
import { CHANNELS } from "../../../ipc/channels.js";
import type {
  WorkspaceHostEvent,
  WorktreePruneRetainedEntry,
} from "../../../../shared/types/workspace-host.js";
import type { MainProcessToastPayload } from "../../../../shared/types/ipc/maps.js";
import type {
  WorktreeLifecyclePhase,
  WorktreeLifecycleState,
} from "../../../../shared/types/worktree.js";
import type { ProcessEntry, CopyTreeProgressCallback } from "../types.js";
import type { WorkspaceHostProcess } from "../../WorkspaceHostProcess.js";

vi.mock("../../../ipc/utils.js", () => ({
  broadcastToRenderer: vi.fn(),
}));

vi.mock("../../events.js", () => ({
  events: { emit: vi.fn() },
}));

vi.mock("../../GitServiceCache.js", () => ({
  gitServiceCache: { delete: vi.fn() },
}));

const fileSearchCacheInvalidatorMock = vi.hoisted(() => ({
  handleWorktreeUpdate: vi.fn(),
  handleWorktreeRemoved: vi.fn(),
  handleProjectClosed: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("../fileSearchCacheInvalidation.js", () => ({
  fileSearchCacheInvalidator: fileSearchCacheInvalidatorMock,
}));

const statusTimingMock = vi.hoisted(() => ({ complete: vi.fn() }));

vi.mock("../../ProjectSwitchStatusTiming.js", () => ({
  projectSwitchStatusTiming: statusTimingMock,
}));

import { broadcastToRenderer } from "../../../ipc/utils.js";
import { events } from "../../events.js";
import { gitServiceCache } from "../../GitServiceCache.js";
import { BUILTIN_GITHUB_PROVIDER_ID } from "../../../../shared/utils/forgeProviderIds.js";
import type { RateLimitInfo } from "../../../../shared/types/forge.js";

const FAKE_PROVIDER_ID = "acme.gitlab.gitlab";

function forgeRateLimitEvent(
  providerId: string,
  state: RateLimitInfo
): Extract<WorkspaceHostEvent, { type: "forge-rate-limit-changed" }> {
  return { type: "forge-rate-limit-changed", providerId, state };
}

function makeEntry(overrides: Partial<ProcessEntry> = {}): ProcessEntry {
  return {
    host: {
      generateRequestId: () => "r",
      send: vi.fn(),
      sendWithResponse: vi.fn(),
      dispose: vi.fn(),
    } as unknown as WorkspaceHostProcess,
    refCount: 1,
    initPromise: Promise.resolve(),
    currentReadyPromise: Promise.resolve(),
    cleanupTimeout: null,
    windowIds: new Set(),
    projectPath: "/project/test",
    projectId: "test-project-id",
    directPortViews: new Map(),
    ...overrides,
  };
}

function makeWorktreeUpdateEvent(
  overrides: Record<string, unknown> = {}
): Extract<WorkspaceHostEvent, { type: "worktree-update" }> {
  return {
    type: "worktree-update",
    worktree: {
      id: "wt-1",
      path: "/project/test",
      name: "test-worktree",
      isCurrent: true,
      worktreeId: "wt-1",
      ...overrides,
    },
    epoch: "550e8400-e29b-41d4-a716-446655440000",
    seq: 1,
  };
}

describe("WorkspaceHostEventRouter", () => {
  let router: WorkspaceHostEventRouter;
  let copyTreeCallbacks: Map<string, CopyTreeProgressCallback>;

  beforeEach(() => {
    vi.clearAllMocks();
    // `sys:worktree:update` is now coalesced behind a 50ms trailing-edge timer
    // (#10769). Fake timers let tests advance past the window deterministically;
    // the forge guard tests override Date.now with their own spies as needed.
    vi.useFakeTimers();
    copyTreeCallbacks = new Map();
    router = new WorkspaceHostEventRouter({
      emit: vi.fn(),
      worktreePathToProject: new Map(),
      copyTreeProgressCallbacks: copyTreeCallbacks,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Number of ms past the `sys:worktree:update` debounce window.
  const SYS_WORKTREE_DEBOUNCE_MS = 50;

  describe("worktree-tick", () => {
    const EPOCH = "550e8400-e29b-41d4-a716-446655440000";
    function tickEvent(
      tick: Record<string, unknown>,
      epoch = EPOCH
    ): Extract<WorkspaceHostEvent, { type: "worktree-tick" }> {
      return {
        type: "worktree-tick",
        tick: { worktreeId: "wt-1", path: "/project/test", generation: 1, ...tick },
        epoch,
        seq: 2,
      };
    }

    it("expands onto the last full snapshot and routes it like a worktree-update", () => {
      const emit = vi.fn();
      router = new WorkspaceHostEventRouter({
        emit,
        worktreePathToProject: new Map(),
        copyTreeProgressCallbacks: copyTreeCallbacks,
      });
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({ generation: 1, modifiedCount: 4, workingTreeChangedAt: 10 })
      );
      emit.mockClear();
      fileSearchCacheInvalidatorMock.handleWorktreeUpdate.mockClear();

      router.routeHostEvent(
        entry,
        tickEvent({ workingTreeChangedAt: 20, pathMembershipChangedAt: 15, timestamp: 99 })
      );

      // The membership stamp is what the invalidator reads, so a tick must not
      // lose it on the way through (#13595).
      const expected = expect.objectContaining({
        id: "wt-1",
        modifiedCount: 4,
        workingTreeChangedAt: 20,
        pathMembershipChangedAt: 15,
        timestamp: 99,
      });
      expect(emit).toHaveBeenCalledWith("worktree-update", {
        worktree: expected,
        projectPath: entry.projectPath,
      });
      expect(fileSearchCacheInvalidatorMock.handleWorktreeUpdate).toHaveBeenCalledWith(expected, {
        projectPath: entry.projectPath,
        hostEpoch: EPOCH,
      });
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);
      expect(events.emit).toHaveBeenCalledWith("sys:worktree:update", expected);
    });

    function setup() {
      const emit = vi.fn();
      router = new WorkspaceHostEventRouter({
        emit,
        worktreePathToProject: new Map(),
        copyTreeProgressCallbacks: copyTreeCallbacks,
      });
      const entry = makeEntry();
      const updates = () => emit.mock.calls.filter(([name]) => name === "worktree-update");
      return { entry, emit, updates };
    }

    it("drops a tick with no base snapshot", () => {
      const { entry, updates } = setup();
      router.routeHostEvent(entry, tickEvent({}));
      expect(updates()).toHaveLength(0);
    });

    it("drops a tick from another monitor incarnation", () => {
      const { entry, emit, updates } = setup();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ generation: 2 }));
      emit.mockClear();
      router.routeHostEvent(entry, tickEvent({ generation: 1 }));
      expect(updates()).toHaveLength(0);
    });

    it("drops a tick after the worktree was removed", () => {
      const { entry, emit, updates } = setup();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ generation: 1 }));
      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "wt-1",
        epoch: EPOCH,
        seq: 3,
      });
      emit.mockClear();
      router.routeHostEvent(entry, tickEvent({}));
      expect(updates()).toHaveLength(0);
    });

    it("drops a tick from a new host run until that run's full snapshot arrives", () => {
      const { entry, emit, updates } = setup();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ generation: 1 }));
      emit.mockClear();
      router.routeHostEvent(entry, tickEvent({}, "another-host-run"));
      expect(updates()).toHaveLength(0);

      router.routeHostEvent(entry, {
        ...makeWorktreeUpdateEvent({ generation: 1, modifiedCount: 7 }),
        epoch: "another-host-run",
      });
      emit.mockClear();
      router.routeHostEvent(entry, tickEvent({ workingTreeChangedAt: 3 }, "another-host-run"));
      expect(updates()).toEqual([
        [
          "worktree-update",
          expect.objectContaining({
            worktree: expect.objectContaining({ modifiedCount: 7, workingTreeChangedAt: 3 }),
          }),
        ],
      ]);
    });

    it("keeps the replacement's base when a retired monitor's snapshot lands late", () => {
      const { entry, emit, updates } = setup();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ generation: 2, modifiedCount: 2 }));
      // The late one still reaches consumers exactly as before.
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ generation: 1, modifiedCount: 1 }));
      expect(updates()).toHaveLength(2);
      emit.mockClear();

      router.routeHostEvent(entry, tickEvent({ generation: 2 }));
      expect(updates()).toEqual([
        [
          "worktree-update",
          expect.objectContaining({
            worktree: expect.objectContaining({ generation: 2, modifiedCount: 2 }),
          }),
        ],
      ]);
    });
  });

  describe("resource teardown announcement (#13742)", () => {
    const teardown = (state: WorktreeLifecycleState, startedAt = 100) =>
      makeWorktreeUpdateEvent({
        lifecycleStatus: {
          phase: "resource-teardown" as WorktreeLifecyclePhase,
          state,
          startedAt,
        },
      });
    const announced = () =>
      vi
        .mocked(events.emit)
        .mock.calls.filter(([name]) => name === "sys:worktree:resource-teardown");

    it("announces a successful teardown before the sys-bus coalescing window drains", () => {
      router.routeHostEvent(makeEntry(), teardown("success"));

      expect(announced()).toEqual([
        ["sys:worktree:resource-teardown", { worktreeId: "wt-1", timestamp: expect.any(Number) }],
      ]);
    });

    it("announces each teardown once, however often its settled status repeats", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, teardown("success", 100));
      router.routeHostEvent(entry, teardown("success", 100));
      router.routeHostEvent(entry, teardown("success", 200));

      expect(announced()).toHaveLength(2);
    });

    it.each(["running", "failed", "timed-out"] as const)(
      "announces nothing for a teardown that is %s",
      (state) => {
        router.routeHostEvent(makeEntry(), teardown(state));

        expect(announced()).toEqual([]);
      }
    );
  });

  describe("file-search cache invalidation", () => {
    it("hands every worktree-update snapshot to the invalidator", () => {
      // The router does not decide; it delivers. The `pathMembershipChangedAt`
      // comparison that keeps a branch or PR-state snapshot from costing a
      // rebuild lives in FileSearchCacheInvalidator and is tested there.
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({ workingTreeChangedAt: 1234 });

      router.routeHostEvent(entry, event);

      expect(fileSearchCacheInvalidatorMock.handleWorktreeUpdate).toHaveBeenCalledWith(
        event.worktree,
        // The producer identity the invalidator needs to tell one host's stream
        // from another's, and to notice a host restart.
        { projectPath: entry.projectPath, hostEpoch: event.epoch }
      );
    });

    it("invalidates before the sys-bus coalescing window drains", () => {
      // A keystroke landing in the same tick as the change must see the dropped
      // index, so this deliberately does NOT ride the 50ms debounce.
      const entry = makeEntry();

      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ workingTreeChangedAt: 1234 }));

      expect(fileSearchCacheInvalidatorMock.handleWorktreeUpdate).toHaveBeenCalledTimes(1);
      expect(events.emit).not.toHaveBeenCalledWith("sys:worktree:update", expect.anything());
    });

    it("drops the index when a worktree is removed", () => {
      // Covers external removals (`git worktree remove`, IDE cleanup), which the
      // WORKTREE_DELETE handler's own invalidate call never sees.
      const entry = makeEntry();

      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "/project/test/wt",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 2,
      });

      expect(fileSearchCacheInvalidatorMock.handleWorktreeRemoved).toHaveBeenCalledWith(
        "/project/test/wt"
      );
    });
  });

  describe("worktree-prune-retained (#12790, #18440)", () => {
    const kept = (
      name: string,
      loss = "1 submodule commit that exists nowhere else (abc subj)"
    ) => ({
      adminDir: `/project/test/.git/worktrees/${name}`,
      worktreePath: `/project/${name}`,
      loss,
    });
    const retained = (...entries: WorktreePruneRetainedEntry[]) =>
      ({ type: "worktree-prune-retained", entries }) as const;

    function view(
      id: number,
      send: (...args: unknown[]) => void,
      state: { destroyed?: boolean; crashed?: boolean; url?: string } = {}
    ) {
      return {
        id,
        isDestroyed: () => state.destroyed ?? false,
        isCrashed: () => state.crashed ?? false,
        getURL: () => state.url ?? "app://daintree/index.html",
        send,
      };
    }

    /** A project with no view attached yet, as during a prewarm. */
    function viewlessEntry(): ProcessEntry {
      return makeEntry({ directPortViews: new Map() as never });
    }

    function attach(entry: ProcessEntry, id: number, send: (...args: unknown[]) => void): void {
      (entry.directPortViews as Map<number, unknown>).set(id, view(id, send));
      router.retryPruneRetained(entry);
    }

    function viewEntry(viewIds: number[] = [7]): {
      entry: ProcessEntry;
      sends: ReturnType<typeof vi.fn>[];
    } {
      const sends = viewIds.map(() => vi.fn());
      const entry = makeEntry({
        directPortViews: new Map(viewIds.map((id, i) => [id, view(id, sends[i])])) as never,
      });
      return { entry, sends };
    }

    function toasts(send: ReturnType<typeof vi.fn>): MainProcessToastPayload[] {
      return send.mock.calls
        .filter(([channel]) => channel === CHANNELS.NOTIFICATION_SHOW_TOAST)
        .map(([, payload]) => payload as MainProcessToastPayload);
    }

    it("shows one short warning for a whole sweep, with the detail in the inbox row", () => {
      const { entry, sends } = viewEntry();
      const entries = Array.from({ length: 10 }, (_, i) =>
        kept(`wt-${i}`, `1 submodule commit that exists nowhere else (abc subj-${i})`)
      );

      router.routeHostEvent(entry, retained(...entries));

      const shown = toasts(sends[0]);
      expect(shown).toHaveLength(1);
      const [toast] = shown;
      expect(toast.type).toBe("warning");
      // Not held behind the startup quiet period or quiet hours.
      expect(toast.urgent).toBe(true);
      expect(toast.title).toContain("10 deleted worktrees");
      // The toast names no folder and no commit; the inbox row names them all.
      expect(toast.message).not.toContain("/project");
      expect(toast.message).not.toContain("abc subj");
      for (const item of entries) {
        expect(toast.inboxMessage).toContain(item.worktreePath);
        expect(toast.inboxMessage).toContain(path.join(item.adminDir, "modules"));
        expect(toast.inboxMessage).toContain(item.loss);
      }
      // The shared instruction is stated once, not per worktree.
      expect(toast.inboxMessage!.split(toast.message)).toHaveLength(2);
      expect(toast.action).toMatchObject({
        ipcChannel: CHANNELS.CLIPBOARD_WRITE_TEXT,
        data: entries.map((item) => path.join(item.adminDir, "modules")).join("\n"),
      });
      // Scoped to the owning project, not every window.
      expect(broadcastToRenderer).not.toHaveBeenCalled();
    });

    it("copies the one recovery folder for a single kept entry", () => {
      const { entry, sends } = viewEntry();

      router.routeHostEvent(entry, retained(kept("wt")));

      const [toast] = toasts(sends[0]);
      expect(toast.title).toContain("1 deleted worktree");
      expect(toast.title).not.toContain("worktrees");
      expect(toast.action?.data).toBe(path.join("/project/test/.git/worktrees/wt", "modules"));
      expect(toast.historyId).toBeTruthy();
    });

    it("stays quiet when a sweep keeps nothing new, and names only the new entries otherwise", () => {
      const { entry, sends } = viewEntry();

      router.routeHostEvent(entry, retained(kept("a")));
      router.routeHostEvent(entry, retained(kept("a")));
      expect(toasts(sends[0])).toHaveLength(1);

      router.routeHostEvent(entry, retained(kept("a"), kept("b")));
      const shown = toasts(sends[0]);
      expect(shown).toHaveLength(2);
      expect(shown[1].title).toContain("1 deleted worktree");
      expect(shown[1].action?.data).toBe(path.join("/project/test/.git/worktrees/b", "modules"));
    });

    it("shows an entry again when what its stores hold or where it pointed changes", () => {
      const { entry, sends } = viewEntry();

      router.routeHostEvent(entry, retained(kept("a", "1 submodule commit (abc first)")));
      router.routeHostEvent(entry, retained(kept("a", "1 submodule commit (def second)")));
      router.routeHostEvent(
        entry,
        retained({ ...kept("a", "1 submodule commit (def second)"), worktreePath: "/elsewhere/a" })
      );

      expect(toasts(sends[0])).toHaveLength(3);
    });

    it("holds a warning raised before any view attached until one can show it", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, retained(kept("a")));

      const send = vi.fn();
      entry.directPortViews.set(7, view(7, send) as never);
      router.routeHostEvent(entry, retained(kept("a")));

      expect(toasts(send)).toHaveLength(1);
    });

    it("holds the warning while every attached view is already destroyed", () => {
      const entry = makeEntry({
        directPortViews: new Map([[7, view(7, vi.fn(), { destroyed: true })]]) as never,
      });
      router.routeHostEvent(entry, retained(kept("a")));

      const send = vi.fn();
      entry.directPortViews.set(8, view(8, send) as never);
      router.routeHostEvent(entry, retained(kept("a")));

      expect(toasts(send)).toHaveLength(1);
    });

    it("shows the warning again when the only view's send threw mid-teardown", () => {
      const throwing = vi.fn(() => {
        throw new Error("Render frame was disposed");
      });
      const entry = makeEntry({
        directPortViews: new Map([[7, view(7, throwing)]]) as never,
      });
      router.routeHostEvent(entry, retained(kept("a")));
      expect(throwing).toHaveBeenCalledTimes(1);

      entry.directPortViews.clear();
      const send = vi.fn();
      entry.directPortViews.set(8, view(8, send) as never);
      router.routeHostEvent(entry, retained(kept("a")));

      expect(toasts(send)).toHaveLength(1);
    });

    it("still reaches a healthy view when a sibling's send throws, and counts that as shown", () => {
      const throwing = vi.fn(() => {
        throw new Error("Render frame was disposed");
      });
      const send = vi.fn();
      const entry = makeEntry({
        directPortViews: new Map([
          [7, view(7, throwing)],
          [8, view(8, send)],
        ]) as never,
      });

      router.routeHostEvent(entry, retained(kept("a")));
      router.routeHostEvent(entry, retained(kept("a")));

      expect(toasts(send)).toHaveLength(1);
    });

    it("lists an entry whose stores couldn't be checked with the reason", () => {
      const { entry, sends } = viewEntry();

      router.routeHostEvent(
        entry,
        retained(kept("a"), {
          adminDir: "/project/test/.git/worktrees/b",
          loss: "submodule contents that could not be inspected",
        })
      );

      const [toast] = toasts(sends[0]);
      // No checkout path: the entry is named after its admin directory.
      expect(toast.inboxMessage).toMatch(/^b$/m);
      expect(toast.inboxMessage).toContain("submodule contents that could not be inspected");
      expect(toast.inboxMessage).toContain(path.join("/project/test/.git/worktrees/b", "modules"));
    });

    it("holds the warning until a view of the project attaches", () => {
      const send = vi.fn();
      const entry = viewlessEntry();

      router.routeHostEvent(entry, retained(kept("a")));
      // Retried as soon as a view attaches, without waiting for a sweep that
      // may never come.
      attach(entry, 7, send);
      expect(toasts(send)).toHaveLength(1);

      // Shown now: neither a later sweep nor another retry repeats it.
      router.routeHostEvent(entry, retained(kept("a")));
      router.retryPruneRetained(entry);
      expect(toasts(send)).toHaveLength(1);
    });

    it("retries nothing for a project with no held warning", () => {
      const { entry, sends } = viewEntry();

      router.retryPruneRetained(entry);

      expect(toasts(sends[0])).toHaveLength(0);
    });

    it("retries nothing once disposed", () => {
      const send = vi.fn();
      const entry = viewlessEntry();
      router.routeHostEvent(entry, retained(kept("a")));

      router.dispose();
      attach(entry, 7, send);

      expect(toasts(send)).toHaveLength(0);
    });

    it("holds the warning while the only view's renderer is dead", () => {
      const send = vi.fn();
      const state = { crashed: true };
      const entry = makeEntry({
        directPortViews: new Map([[7, view(7, send, state)]]) as never,
      });

      router.routeHostEvent(entry, retained(kept("a")));
      expect(toasts(send)).toHaveLength(0);

      // The replacement renderer attaches its port again.
      state.crashed = false;
      router.retryPruneRetained(entry);
      expect(toasts(send)).toHaveLength(1);
    });

    it("holds the warning while the only view shows the crash-recovery page", () => {
      const send = vi.fn();
      const state = { url: "app://daintree/recovery.html" };
      const entry = makeEntry({
        directPortViews: new Map([[7, view(7, send, state)]]) as never,
      });

      router.routeHostEvent(entry, retained(kept("a")));
      expect(toasts(send)).toHaveLength(0);

      // Recovered: the app document attaches its port again.
      state.url = "app://daintree/index.html";
      router.retryPruneRetained(entry);
      expect(toasts(send)).toHaveLength(1);
    });

    it("skips a view of another project that joined the entry by window during a switch", () => {
      const own = vi.fn();
      const incoming = vi.fn();
      const viewProjects = new Map([
        [7, "test-project-id"],
        [8, "other-project-id"],
      ]);
      setWindowRegistry({
        getByWebContentsId: () => ({
          services: {
            projectViewManager: {
              getProjectIdForWebContents: (id: number) => viewProjects.get(id) ?? null,
            },
          },
        }),
      } as unknown as WindowRegistry);
      try {
        const entry = makeEntry({
          directPortViews: new Map([
            [8, view(8, incoming)],
            [7, view(7, own)],
          ]) as never,
        });

        router.routeHostEvent(entry, retained(kept("a")));

        expect(toasts(incoming)).toHaveLength(0);
        expect(toasts(own)).toHaveLength(1);
      } finally {
        setWindowRegistry(null as unknown as WindowRegistry);
      }
    });

    /** Places each view in a project, as its window's view manager would. */
    function placeViews(viewProjects: Map<number, string>): void {
      setWindowRegistry({
        getByWebContentsId: () => ({
          services: {
            projectViewManager: {
              getProjectIdForWebContents: (id: number) => viewProjects.get(id) ?? null,
            },
          },
        }),
      } as unknown as WindowRegistry);
    }

    it("holds the warning while the only attached view shows another project", () => {
      placeViews(
        new Map([
          [7, "test-project-id"],
          [8, "other-project-id"],
        ])
      );
      try {
        const incoming = vi.fn();
        const entry = makeEntry({
          directPortViews: new Map([[8, view(8, incoming)]]) as never,
        });
        router.routeHostEvent(entry, retained(kept("a")));
        expect(toasts(incoming)).toHaveLength(0);

        // The project's own view attaches; the other project's view still
        // gets nothing.
        const own = vi.fn();
        attach(entry, 7, own);
        expect(toasts(own)).toHaveLength(1);
        expect(toasts(incoming)).toHaveLength(0);
      } finally {
        setWindowRegistry(null as unknown as WindowRegistry);
      }
    });

    function routerWithRegistryId(id: string): WorkspaceHostEventRouter {
      return new WorkspaceHostEventRouter({
        emit: vi.fn(),
        worktreePathToProject: new Map(),
        copyTreeProgressCallbacks: new Map(),
        currentProjectId: () => id,
      });
    }

    it("reaches a view of a project re-added under a new id while its host stayed warm", () => {
      placeViews(new Map([[7, "re-added-id"]]));
      const current = routerWithRegistryId("re-added-id");
      try {
        // The entry still carries the id it was spawned with, and the view
        // attaches only after the sweep.
        const entry = makeEntry({ directPortViews: new Map() as never });
        current.routeHostEvent(entry, retained(kept("a")));

        const send = vi.fn();
        (entry.directPortViews as Map<number, unknown>).set(7, view(7, send));
        current.retryPruneRetained(entry);

        expect(toasts(send)).toHaveLength(1);
      } finally {
        current.dispose();
        setWindowRegistry(null as unknown as WindowRegistry);
      }
    });

    it("still reaches the project's view once its registry row is gone", () => {
      // A removed project's lookup answers with a path hash no view carries.
      placeViews(new Map([[7, "test-project-id"]]));
      const current = routerWithRegistryId("hash-of-path");
      try {
        const send = vi.fn();
        const entry = makeEntry({
          directPortViews: new Map([[7, view(7, send)]]) as never,
        });

        current.routeHostEvent(entry, retained(kept("a")));

        expect(toasts(send)).toHaveLength(1);
      } finally {
        current.dispose();
        setWindowRegistry(null as unknown as WindowRegistry);
      }
    });

    it("keeps a held entry a later sweep couldn't settle, alongside what that sweep kept", () => {
      const send = vi.fn();
      const entry = viewlessEntry();
      router.routeHostEvent(entry, retained(kept("a")));
      router.routeHostEvent(entry, {
        ...retained(kept("b")),
        unsettled: ["/project/test/.git/worktrees/a"],
        complete: true,
      });

      attach(entry, 7, send);

      const [toast] = toasts(send);
      expect(toast.title).toContain("2 deleted worktrees");
      expect(toast.inboxMessage).toContain(path.join("/project/test/.git/worktrees/a", "modules"));
      expect(toast.inboxMessage).toContain(path.join("/project/test/.git/worktrees/b", "modules"));
    });

    it("keeps every held entry when the registry couldn't be read", () => {
      const send = vi.fn();
      const entry = viewlessEntry();
      router.routeHostEvent(entry, retained(kept("a")));
      router.routeHostEvent(entry, { ...retained(), complete: false });

      attach(entry, 7, send);

      expect(toasts(send)).toHaveLength(1);
    });

    it("drops a held warning once a complete sweep cleaned its entry up", () => {
      const send = vi.fn();
      const entry = viewlessEntry();
      router.routeHostEvent(entry, retained(kept("a")));
      router.routeHostEvent(entry, { ...retained(), unsettled: [], complete: true });

      attach(entry, 7, send);

      expect(toasts(send)).toHaveLength(0);
    });

    it("gives every view of the project the same inbox row id", () => {
      const { entry, sends } = viewEntry([7, 8]);

      router.routeHostEvent(entry, retained(kept("a"), kept("b")));

      const [first] = toasts(sends[0]);
      const [second] = toasts(sends[1]);
      expect(first.historyId).toBeTruthy();
      expect(second.historyId).toBe(first.historyId);

      router.routeHostEvent(entry, retained(kept("a"), kept("b"), kept("c")));
      // A later sweep is its own row.
      expect(toasts(sends[0])[1].historyId).not.toBe(first.historyId);
    });
  });

  describe("inotify-limit-reached dedup", () => {
    it("fires toast on first emit", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, { type: "inotify-limit-reached" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ type: "warning" })
      );
    });

    it("suppresses duplicate toasts from subsequent hosts", () => {
      const entryA = makeEntry({ projectPath: "/a" });
      const entryB = makeEntry({ projectPath: "/b" });

      router.routeHostEvent(entryA, { type: "inotify-limit-reached" });
      router.routeHostEvent(entryB, { type: "inotify-limit-reached" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
    });
  });

  describe("inotify-limit-reached by limit", () => {
    it.each([
      ["watches", "Linux inotify watch limit", "sudo sysctl fs.inotify.max_user_watches=524288"],
      [
        "instances",
        "Linux inotify instance limit",
        "sudo sysctl fs.inotify.max_user_instances=1024",
      ],
    ] as const)("names the %s limit and offers its own fix", (limit, message, command) => {
      router.routeHostEvent(makeEntry(), { type: "inotify-limit-reached", limit });

      expect(broadcastToRenderer).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          message: expect.stringContaining(message),
          action: expect.objectContaining({ data: command }),
        })
      );
    });

    it("toasts each limit once, so an instance limit still shows after a watch limit", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, { type: "inotify-limit-reached", limit: "watches" });
      router.routeHostEvent(entry, { type: "inotify-limit-reached", limit: "watches" });
      router.routeHostEvent(entry, { type: "inotify-limit-reached", limit: "instances" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
    });

    it("reads an event from an older host without a limit as the watch limit", () => {
      router.routeHostEvent(makeEntry(), { type: "inotify-limit-reached" });

      expect(broadcastToRenderer).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          action: expect.objectContaining({ data: expect.stringContaining("max_user_watches") }),
        })
      );
    });
  });

  describe("emfile-limit-reached dedup", () => {
    it("fires toast on first emit", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, { type: "emfile-limit-reached" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ type: "warning" })
      );
    });

    it("suppresses duplicate toasts from subsequent hosts", () => {
      const entryA = makeEntry({ projectPath: "/a" });
      const entryB = makeEntry({ projectPath: "/b" });

      router.routeHostEvent(entryA, { type: "emfile-limit-reached" });
      router.routeHostEvent(entryB, { type: "emfile-limit-reached" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
    });
  });

  describe("switch-status-timing (#12461)", () => {
    it("hands the view's report to the switch timing without relaying it anywhere", () => {
      const emit = vi.fn();
      const localRouter = new WorkspaceHostEventRouter({
        emit,
        worktreePathToProject: new Map(),
        copyTreeProgressCallbacks: new Map(),
      });
      const entry = makeEntry();
      const event: Extract<WorkspaceHostEvent, { type: "switch-status-timing" }> = {
        type: "switch-status-timing",
        switchId: "switch-1",
        rendererAppliedAt: 2_000,
        rendererStatusCount: 1,
        host: {
          loadStartedAt: 100,
          enumeratedAt: 200,
          firstSnapshotAt: 210,
          firstStatusAt: [1_900],
          monitorCount: 1,
        },
      };
      localRouter.routeHostEvent(entry, event);

      expect(statusTimingMock.complete).toHaveBeenCalledWith(event);
      expect(broadcastToRenderer).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });
  });

  describe("watcher-recovered resets one-shot toast guards", () => {
    it("does not emit a toast itself", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, { type: "watcher-recovered" });

      expect(broadcastToRenderer).not.toHaveBeenCalled();
    });

    it("re-arms the inotify toast so a relapse re-notifies", () => {
      const entry = makeEntry();

      router.routeHostEvent(entry, { type: "inotify-limit-reached" });
      router.routeHostEvent(entry, { type: "inotify-limit-reached" });
      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);

      router.routeHostEvent(entry, { type: "watcher-recovered" });
      router.routeHostEvent(entry, { type: "inotify-limit-reached" });
      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
    });

    it("re-arms the emfile toast so a relapse re-notifies", () => {
      const entry = makeEntry();

      router.routeHostEvent(entry, { type: "emfile-limit-reached" });
      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);

      router.routeHostEvent(entry, { type: "watcher-recovered" });
      router.routeHostEvent(entry, { type: "emfile-limit-reached" });
      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
    });
  });

  describe("inotify and emfile are independent", () => {
    it("allows both limit types to fire independently", () => {
      const entry = makeEntry();

      router.routeHostEvent(entry, { type: "inotify-limit-reached" });
      router.routeHostEvent(entry, { type: "emfile-limit-reached" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
    });
  });

  describe("sys:worktree:update debounce (#10769)", () => {
    function sysUpdateCalls() {
      return (events.emit as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c) => c[0] === "sys:worktree:update"
      );
    }

    it("does not emit on the sys bus synchronously — it waits for the window", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent());

      expect(events.emit).not.toHaveBeenCalledWith("sys:worktree:update", expect.anything());

      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);
      expect(sysUpdateCalls()).toHaveLength(1);
    });

    it("still emits worktree-update on the plugin bus synchronously (not debounced)", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent();

      router.routeHostEvent(entry, event);

      const emit = router as unknown as { emit: ReturnType<typeof vi.fn> };
      expect(emit.emit).toHaveBeenCalledWith("worktree-update", {
        worktree: event.worktree,
        projectPath: entry.projectPath,
      });
    });

    it("collapses rapid same-worktree updates into one emit carrying the latest snapshot", () => {
      const entry = makeEntry();
      const first = makeWorktreeUpdateEvent({ branch: "old" });
      const last = makeWorktreeUpdateEvent({ branch: "new" });

      router.routeHostEvent(entry, first);
      router.routeHostEvent(entry, last);
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      const calls = sysUpdateCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toBe(last.worktree);
    });

    it("emits once per distinct worktree in a burst", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ id: "wt-1", worktreeId: "wt-1" }));
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ id: "wt-2", worktreeId: "wt-2" }));
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      expect(sysUpdateCalls()).toHaveLength(2);
    });

    it("keys off the resolved path when worktreeId is missing", () => {
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({ worktreeId: undefined, path: "/p/a" })
      );
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({ worktreeId: undefined, path: "/p/b" })
      );
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      expect(sysUpdateCalls()).toHaveLength(2);
    });

    it("dispose() before the window elapses drops the pending emit", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent());
      router.dispose();
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      expect(events.emit).not.toHaveBeenCalledWith("sys:worktree:update", expect.anything());
    });

    it("ignores worktree-update routed after dispose()", () => {
      const entry = makeEntry();
      router.dispose();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent());
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      expect(events.emit).not.toHaveBeenCalledWith("sys:worktree:update", expect.anything());
    });

    it("drops a pending update when the worktree is removed within the window", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, makeWorktreeUpdateEvent({ id: "wt-1", worktreeId: "wt-1" }));
      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "wt-1",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 2,
      });
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      // The remove fires synchronously; the queued update must NOT fire after it.
      expect(events.emit).toHaveBeenCalledWith(
        "sys:worktree:remove",
        expect.objectContaining({ worktreeId: "wt-1" })
      );
      expect(events.emit).not.toHaveBeenCalledWith("sys:worktree:update", expect.anything());
    });
  });

  describe("sys:worktree:remove (#9084)", () => {
    it("emits sys:worktree:remove when a worktree-removed event arrives", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "wt-deleted",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 1,
      });

      expect(events.emit).toHaveBeenCalledWith(
        "sys:worktree:remove",
        expect.objectContaining({ worktreeId: "wt-deleted" })
      );
    });

    it("evicts the GitService cache entry for the removed worktree path", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "/project/test/wt-deleted",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 1,
      });

      expect(gitServiceCache.delete).toHaveBeenCalledWith("/project/test/wt-deleted");
    });
  });

  describe("worktree-activated (#9945)", () => {
    it("forwards non-silent activations to the plugin bus", () => {
      const entry = makeEntry({ projectPath: "/project/foo" });
      router.routeHostEvent(entry, {
        type: "worktree-activated",
        worktreeId: "wt-1",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 1,
      });

      // The injected `emit` (the `WorkspaceClient` internal bus) is the
      // surface `PluginService.subscribeWorktreeEvent` listens on for
      // host-originated activations. A non-silent Main-originated
      // activation (the `WorkspaceClient.setActiveWorktree` path that
      // forwards silent: false) must still notify plugin subscribers.
      const emit = router as unknown as { emit: ReturnType<typeof vi.fn> };
      expect(emit.emit).toHaveBeenCalledWith("worktree-activated", {
        worktreeId: "wt-1",
        projectPath: "/project/foo",
      });
    });

    it("suppresses the plugin-bus emit when silent=true (#9945 regression guard)", () => {
      // The renderer IPC path calls
      // `WorkspaceClient.setActiveWorktree(id, winId, { silent: true })`
      // (lifecycle.ts:53) so the legacy `CHANNELS.WORKTREE_ACTIVATED` echo
      // and `WorkspaceClient`-level plugin emit are suppressed. The host
      // propagates `silent` onto the `worktree-activated` event; this
      // router case must mirror the suppression or plugin subscribers to
      // `onDidChangeActiveWorktree` would receive notifications the
      // caller explicitly marked silent (and the non-silent path would
      // double-notify).
      const entry = makeEntry({ projectPath: "/project/foo" });
      router.routeHostEvent(entry, {
        type: "worktree-activated",
        worktreeId: "wt-1",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 1,
        silent: true,
      });

      const emit = router as unknown as { emit: ReturnType<typeof vi.fn> };
      expect(emit.emit).not.toHaveBeenCalled();
    });
  });

  describe("pr-detected IPC payload (#8870)", () => {
    function makeWebContents() {
      return {
        isDestroyed: () => false,
        send: vi.fn(),
      } as unknown as Electron.WebContents;
    }

    it("includes linked, branchName, and providerId on the renderer payload", () => {
      // Without these fields the renderer's `event.linked ?? existing.linked`
      // falls back to (typically null) existing.linked and the PR sub-row
      // never renders. The regression dropped the fields silently after #8452.
      const wc = makeWebContents();
      const entry = makeEntry();
      entry.directPortViews.set(1, wc);

      const linked = {
        providerId: BUILTIN_GITHUB_PROVIDER_ID,
        pr: {
          ref: {
            providerId: BUILTIN_GITHUB_PROVIDER_ID,
            owner: "acme",
            repo: "demo",
            number: 42,
            rawData: null,
          },
          title: "Fix the thing",
          url: "https://github.com/acme/demo/pull/42",
          state: "open" as const,
        },
      };

      const event: Extract<WorkspaceHostEvent, { type: "pr-detected" }> = {
        type: "pr-detected",
        worktreeId: "wt-1",
        prNumber: 42,
        prUrl: "https://github.com/acme/demo/pull/42",
        prState: "open",
        prTitle: "Fix the thing",
        branchName: "feature/x",
        providerId: BUILTIN_GITHUB_PROVIDER_ID,
        linked,
      };

      router.routeHostEvent(entry, event);

      expect(wc.send).toHaveBeenCalledTimes(1);
      const [channel, payload] = (wc.send as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(channel).toBe(CHANNELS.PR_DETECTED);
      expect(payload).toMatchObject({
        worktreeId: "wt-1",
        prNumber: 42,
        branchName: "feature/x",
        providerId: BUILTIN_GITHUB_PROVIDER_ID,
        linked,
      });
    });
  });

  describe("issue-detected IPC payload (#8870)", () => {
    function makeWebContents() {
      return {
        isDestroyed: () => false,
        send: vi.fn(),
      } as unknown as Electron.WebContents;
    }

    it("includes linked, branchName, and providerId on the renderer payload", () => {
      const wc = makeWebContents();
      const entry = makeEntry();
      entry.directPortViews.set(1, wc);

      const linked = {
        providerId: BUILTIN_GITHUB_PROVIDER_ID,
        issue: {
          ref: {
            providerId: BUILTIN_GITHUB_PROVIDER_ID,
            owner: "acme",
            repo: "demo",
            number: 7,
            rawData: null,
          },
          title: "Reported bug",
        },
      };

      const event: Extract<WorkspaceHostEvent, { type: "issue-detected" }> = {
        type: "issue-detected",
        worktreeId: "wt-1",
        issueNumber: 7,
        issueTitle: "Reported bug",
        branchName: "feature/issue-7",
        providerId: BUILTIN_GITHUB_PROVIDER_ID,
        linked,
      };

      router.routeHostEvent(entry, event);

      expect(wc.send).toHaveBeenCalledTimes(1);
      const [channel, payload] = (wc.send as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(channel).toBe(CHANNELS.ISSUE_DETECTED);
      expect(payload).toMatchObject({
        worktreeId: "wt-1",
        issueNumber: 7,
        branchName: "feature/issue-7",
        providerId: BUILTIN_GITHUB_PROVIDER_ID,
        linked,
      });
    });
  });

  describe("cloud resource teardown failure notifications", () => {
    const lifecycleStatus = (
      phase: WorktreeLifecyclePhase,
      state: WorktreeLifecycleState,
      startedAt: number
    ) => ({ phase, state, startedAt });

    const expectedToast = {
      type: "error",
      title: "Cloud resource may still be running",
      message:
        "The teardown script didn't complete — your cloud resource may still be active and billing",
      rateLimitKey: "cloud-teardown-failure",
    };

    it("fires inbox notification when resource-teardown fails", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({
        lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
      });

      router.routeHostEvent(entry, event);

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(
        CHANNELS.NOTIFICATION_SHOW_TOAST,
        expectedToast
      );
    });

    it("fires inbox notification when resource-teardown times out", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({
        lifecycleStatus: lifecycleStatus("resource-teardown", "timed-out", 1000),
      });

      router.routeHostEvent(entry, event);

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(
        CHANNELS.NOTIFICATION_SHOW_TOAST,
        expectedToast
      );
    });

    it("fires when resource teardown is skipped because its commands were not approved", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({
        lifecycleStatus: lifecycleStatus("resource-teardown", "needs-approval", 1000),
      });

      router.routeHostEvent(entry, event);

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      const [channel, payload] = vi.mocked(broadcastToRenderer).mock.calls[0]!;
      expect(channel).toBe(CHANNELS.NOTIFICATION_SHOW_TOAST);
      expect(payload).toMatchObject({
        type: "error",
        title: expectedToast.title,
        rateLimitKey: expectedToast.rateLimitKey,
      });
      expect((payload as { message: string }).message).toMatch(/weren't approved/);
    });

    it("does not fire when a local teardown is skipped for approval", () => {
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("teardown", "needs-approval", 1000),
        })
      );

      expect(broadcastToRenderer).not.toHaveBeenCalled();
    });

    it("still emits the normal worktree-update side-effects when a toast fires", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({
        lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
      });

      router.routeHostEvent(entry, event);
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      expect(events.emit).toHaveBeenCalledWith("sys:worktree:update", event.worktree);
    });

    it("does not fire on resource-teardown success", () => {
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "success", 1000),
        })
      );

      expect(broadcastToRenderer).not.toHaveBeenCalled();
    });

    it("does not fire on local config-teardown failure (asymmetric rule)", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({
        lifecycleStatus: lifecycleStatus("teardown", "failed", 1000),
      });

      router.routeHostEvent(entry, event);
      vi.advanceTimersByTime(SYS_WORKTREE_DEBOUNCE_MS);

      expect(broadcastToRenderer).not.toHaveBeenCalled();
      // Normal routing must still happen even when the toast is skipped.
      expect(events.emit).toHaveBeenCalledWith("sys:worktree:update", event.worktree);
    });

    it("debounces duplicate snapshots of the same (worktreeId, startedAt)", () => {
      const entry = makeEntry();
      const event = makeWorktreeUpdateEvent({
        lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
      });

      router.routeHostEvent(entry, event);
      router.routeHostEvent(entry, event);
      router.routeHostEvent(entry, event);

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
    });

    it("fires again for a new teardown attempt with a different startedAt", () => {
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        })
      );
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 2000),
        })
      );

      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
    });

    it("fires independently for different worktrees with the same startedAt", () => {
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          id: "wt-1",
          worktreeId: "wt-1",
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        })
      );
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          id: "wt-2",
          worktreeId: "wt-2",
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        })
      );

      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
    });

    it("debounce covers different terminal states of the same attempt", () => {
      const entry = makeEntry();
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        })
      );
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "timed-out", 1000),
        })
      );

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
    });

    it("prunes every dedup key for the removed worktree, not just the first (#10842)", () => {
      const entry = makeEntry();
      // Two distinct teardown attempts for wt-1 produce two dedup keys
      // (`wt-1:1000`, `wt-1:2000`).
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        })
      );
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 2000),
        })
      );
      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);

      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "wt-1",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 3,
      });

      // Both keys must be gone — a first-match-only prune would leave wt-1:2000.
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        })
      );
      router.routeHostEvent(
        entry,
        makeWorktreeUpdateEvent({
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 2000),
        })
      );
      expect(broadcastToRenderer).toHaveBeenCalledTimes(4);
    });

    it("only prunes dedup keys for the removed worktree (#10842)", () => {
      const entry = makeEntry();
      const failure = (worktreeId: string) =>
        makeWorktreeUpdateEvent({
          id: worktreeId,
          worktreeId,
          lifecycleStatus: lifecycleStatus("resource-teardown", "failed", 1000),
        });

      router.routeHostEvent(entry, failure("wt-1"));
      router.routeHostEvent(entry, failure("wt-2"));
      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);

      // Remove wt-1 only — wt-2's dedup key must survive.
      router.routeHostEvent(entry, {
        type: "worktree-removed",
        worktreeId: "wt-1",
        epoch: "550e8400-e29b-41d4-a716-446655440000",
        seq: 3,
      });

      // wt-2 is still deduped (no new toast); wt-1 re-fires (key pruned).
      router.routeHostEvent(entry, failure("wt-2"));
      expect(broadcastToRenderer).toHaveBeenCalledTimes(2);
      router.routeHostEvent(entry, failure("wt-1"));
      expect(broadcastToRenderer).toHaveBeenCalledTimes(3);
    });
  });

  describe("linked is the source of truth on re-emit (#8452)", () => {
    it("derives canonical providerId/owner/repo from linked on sys:pr:detected", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, {
        type: "pr-detected",
        worktreeId: "wt-1",
        prNumber: 1234,
        prUrl: "https://gitlab.acme.com/acme-corp/my-project/-/merge_requests/1234",
        prState: "open",
        prTitle: "Add widget",
        providerId: "acme.gitlab",
        linked: {
          providerId: "acme.gitlab",
          pr: {
            ref: {
              providerId: "acme.gitlab",
              owner: "acme-corp",
              repo: "my-project",
              number: 1234,
              rawData: null,
            },
            url: "https://gitlab.acme.com/acme-corp/my-project/-/merge_requests/1234",
            state: "open",
          },
        },
      });

      expect(events.emit).toHaveBeenCalledWith(
        "sys:pr:detected",
        expect.objectContaining({
          worktreeId: "wt-1",
          prNumber: 1234,
          providerId: "acme.gitlab",
          owner: "acme-corp",
          repo: "my-project",
        })
      );
    });

    it("derives canonical providerId/owner/repo from linked on sys:issue:detected", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, {
        type: "issue-detected",
        worktreeId: "wt-2",
        issueNumber: 88,
        issueTitle: "Widget request",
        providerId: "acme.gitlab",
        linked: {
          providerId: "acme.gitlab",
          issue: {
            ref: {
              providerId: "acme.gitlab",
              owner: "acme-corp",
              repo: "my-project",
              number: 88,
              rawData: null,
            },
            title: "Widget request",
          },
        },
      });

      expect(events.emit).toHaveBeenCalledWith(
        "sys:issue:detected",
        expect.objectContaining({
          worktreeId: "wt-2",
          issueNumber: 88,
          providerId: "acme.gitlab",
          owner: "acme-corp",
          repo: "my-project",
        })
      );
    });
  });

  describe("forge-rate-limit-changed (provider-agnostic routing)", () => {
    const blocked: RateLimitInfo = { limit: null, remaining: 0, resetAt: 1_700_000_000_000 };

    it("broadcasts a non-GitHub provider's state on the same channel with its own providerId", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, forgeRateLimitEvent(FAKE_PROVIDER_ID, blocked));

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(CHANNELS.FORGE_RATE_LIMIT_CHANGED, {
        providerId: FAKE_PROVIDER_ID,
        state: blocked,
      });
    });

    it("suppresses an exhausted-quota block within the credential-change guard window", () => {
      const now = 10_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const entry = makeEntry();
        router.updateForgeCredentials(BUILTIN_GITHUB_PROVIDER_ID, {
          kind: "bearer",
          value: "tok",
        });
        router.routeHostEvent(entry, forgeRateLimitEvent(BUILTIN_GITHUB_PROVIDER_ID, blocked));

        expect(broadcastToRenderer).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("applies the guard per-provider — a different provider is unaffected", () => {
      const now = 10_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const entry = makeEntry();
        router.updateForgeCredentials(BUILTIN_GITHUB_PROVIDER_ID, {
          kind: "bearer",
          value: "tok",
        });
        // Fake provider had no credential change — its block is not suppressed.
        router.routeHostEvent(entry, forgeRateLimitEvent(FAKE_PROVIDER_ID, blocked));

        expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
        expect(broadcastToRenderer).toHaveBeenCalledWith(CHANNELS.FORGE_RATE_LIMIT_CHANGED, {
          providerId: FAKE_PROVIDER_ID,
          state: blocked,
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("respects the exact guard-window fence-post (4999 suppress, 5000 pass)", () => {
      const nowSpy = vi.spyOn(Date, "now");
      try {
        nowSpy.mockReturnValue(1_000_000);
        const entry = makeEntry();
        router.updateForgeCredentials(BUILTIN_GITHUB_PROVIDER_ID, {
          kind: "bearer",
          value: "tok",
        });

        // 4999ms after the credential change — still inside the window.
        nowSpy.mockReturnValue(1_004_999);
        router.routeHostEvent(entry, forgeRateLimitEvent(BUILTIN_GITHUB_PROVIDER_ID, blocked));
        expect(broadcastToRenderer).not.toHaveBeenCalled();

        // Exactly 5000ms — `delta < GUARD_MS` is false, so it passes.
        nowSpy.mockReturnValue(1_005_000);
        router.routeHostEvent(entry, forgeRateLimitEvent(BUILTIN_GITHUB_PROVIDER_ID, blocked));
        expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  describe("forge-token-health-changed", () => {
    it("broadcasts provider-keyed token health on the forge channel", () => {
      const entry = makeEntry();
      router.routeHostEvent(entry, {
        type: "forge-token-health-changed",
        providerId: FAKE_PROVIDER_ID,
        isUnhealthy: true,
      });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(CHANNELS.FORGE_TOKEN_HEALTH_CHANGED, {
        providerId: FAKE_PROVIDER_ID,
        isUnhealthy: true,
      });
    });
  });

  describe("forge-remote-changed (#11155)", () => {
    it("broadcasts a project-scoped signal so the renderer re-resolves its provider", () => {
      const entry = makeEntry({ projectPath: "/project/test", projectId: "test-project-id" });
      router.routeHostEvent(entry, { type: "forge-remote-changed" });

      expect(broadcastToRenderer).toHaveBeenCalledTimes(1);
      expect(broadcastToRenderer).toHaveBeenCalledWith(CHANNELS.EVENTS_PUSH, {
        name: "forge:remote-changed",
        payload: { projectId: "test-project-id" },
      });
    });

    it("carries no remote URL — https remotes can embed credentials", () => {
      router.routeHostEvent(makeEntry(), { type: "forge-remote-changed" });

      const [, payload] = vi.mocked(broadcastToRenderer).mock.calls[0]!;
      expect(Object.keys((payload as { payload: Record<string, unknown> }).payload)).toEqual([
        "projectId",
      ]);
    });
  });
});
