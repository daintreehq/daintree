// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ActionManifestEntry } from "@shared/types/actions";
import {
  MCP_CONFIRM_DECISION_MS,
  MCP_CONFIRM_HOLD_GRACE_MS,
  MCP_CONFIRM_QUEUE_HOLD_MS,
  MCP_DISPATCH_TIMEOUT_MS,
} from "@shared/config/mcpConfirmWindow";
import { __resetMcpConfirmStoreForTesting, useMcpConfirmStore } from "@/store/mcpConfirmStore";
import { recipeApprovalDigest } from "@/utils/recipeApprovalDigest";
import { isMcpSpawnFocusSuppressed } from "@/store/mcpSpawnFocusGuard";
import {
  resetStoreAccessorsForTesting,
  setWorktreePathIndexAccessor,
} from "@/store/storeAccessors";
import {
  resetWorktreeSnapshotSyncForTesting,
  trackWorktreeSnapshot,
} from "@/store/worktreeSnapshotSync";
import { beginPanelRestore } from "@/utils/stateHydration/panelRestoreGate";

const mocks = vi.hoisted(() => ({
  listForTransfer: vi.fn(() => [] as ActionManifestEntry[]),
  get: vi.fn((_id: string): ActionManifestEntry | null => null),
  dispatch: vi.fn(),
  getContext: vi.fn((): Record<string, unknown> => ({})),
  buildPreview: vi.fn(),
  // Default for every suite: the delete runs no teardown. `mockClear` keeps
  // the implementation, so this survives `vi.clearAllMocks()`.
  teardownPreview: vi.fn(async () => ({ phases: [] }) as unknown),
  buildGitPreview: vi.fn(),
  // The renderer's own worktree records — the ONLY source of the typed-name
  // gate's identity half (#12115). Empty by default so `resolveMcpConfirmSubject`
  // keeps answering undefined exactly as it did before this store was mocked.
  worktrees: new Map<string, unknown>(),
  viewStoreThrows: false,
  // The renderer's panel roster, read synchronously when a batch kill's
  // checklist is frozen (#12123). Empty by default so nothing else changes.
  panelsById: {} as Record<string, unknown>,
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    listForTransfer: mocks.listForTransfer,
    getDispatchMeta: mocks.get,
    dispatch: mocks.dispatch,
    getContext: mocks.getContext,
  },
}));

// Mock only the fresh-fetch builder; keep the real formatter so the preview
// lines the bridge emits are exercised. Default (set per-test in beforeEach)
// resolves null → no preview, so the confirm-flow tests stay unaffected.
vi.mock("@/components/Worktree/worktreeDeletePreview", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/Worktree/worktreeDeletePreview")>();
  return {
    ...actual,
    buildWorktreeDeletePreview: mocks.buildPreview,
    fetchWorktreeTeardownPreview: mocks.teardownPreview,
  };
});

vi.mock("@/store/panelStore", () => ({
  usePanelStore: { getState: () => ({ panelsById: mocks.panelsById }) },
}));

vi.mock("@/store/createWorktreeStore", () => ({
  getCurrentViewStore: () => {
    // The real one THROWS when no worktree view store is mounted, and both
    // `resolveMcpConfirmSubject` and the typed-name gate depend on failing
    // sanely there — so the mock has to be able to throw too.
    if (mocks.viewStoreThrows) throw new Error("no worktree view store mounted");
    return { getState: () => ({ worktrees: mocks.worktrees }) };
  },
}));

// Same split for the git preview: mock only the fresh fetch, keep the real
// formatter so the emitted lines are genuinely exercised (#11538).
vi.mock("@/components/Git/gitRemoteOperationPreview", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/Git/gitRemoteOperationPreview")>();
  return { ...actual, buildGitRemoteOperationPreview: mocks.buildGitPreview };
});

import {
  useMcpBridge,
  PROTECTED_CLOSE_RATIONALE,
  buildMcpConfirmPreview,
  buildTerminalKillBatchTargets,
  resolveMcpConfirmPreviewTarget,
  resolveMcpConfirmSubject,
  resolveWorktreeDeleteGate,
  tagMcpSpawnSource,
  unseenTimeoutResult,
  worktreeDeleteGateRefusal,
} from "../useMcpBridge";
import {
  WorktreeDeletePreviewError,
  type WorktreeDeletePreviewOutcome,
} from "@/components/Worktree/worktreeDeletePreview";
import { TerminalSpawnSourceSchema } from "@/services/actions/definitions/schemas";
import { hasCautionLine } from "@/lib/mcpPreviewLines";
import type { SubmoduleDeleteRisk } from "@shared/types/submodule";
import { MAX_KILL_BATCH_TERMINALS } from "@shared/types/terminalKillBatch";

/** A completed submodule inventory that found nothing — the ordinary case. */
/** What main grants each confirmation phase of a call it still holds (#14989). */
const HOLD_GRANTS_MS = {
  queued: MCP_CONFIRM_QUEUE_HOLD_MS,
  shown: MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS,
  approved: MCP_DISPATCH_TIMEOUT_MS,
} as const;

function emptySubmoduleRisk(over: Partial<SubmoduleDeleteRisk> = {}): SubmoduleDeleteRisk {
  return {
    entries: [],
    dirtyFiles: [],
    untrackedFiles: [],
    atRiskCommits: [],
    requiresMechanicalForce: false,
    incomplete: false,
    ...over,
  };
}

function safeManifestEntry(overrides: Partial<ActionManifestEntry> = {}): ActionManifestEntry {
  return {
    id: "actions.list",
    name: "actions.list",
    title: "List Actions",
    description: "Read actions",
    category: "test",
    kind: "query",
    danger: "safe",
    enabled: true,
    requiresArgs: false,
    ...overrides,
  };
}

function confirmManifestEntry(overrides: Partial<ActionManifestEntry> = {}): ActionManifestEntry {
  return {
    id: "worktree.delete",
    name: "worktree.delete",
    title: "Delete Worktree",
    description: "Permanently delete a worktree from disk.",
    category: "worktree",
    kind: "command",
    danger: "confirm",
    enabled: true,
    requiresArgs: true,
    ...overrides,
  };
}

/** What the default git preview fixture shows: `main` at one commit, to `origin/main`. */
const MAIN_PUSH_REVIEW = {
  branch: "main",
  headOid: "a".repeat(40),
  destination: { remote: "origin", branch: "main" },
};

// The recipe formatter loads on demand, so its preview lands a few ticks after
// the dispatch rather than within two microtasks.
const recipePreviewsSettled = () =>
  vi.waitFor(() => {
    const { current, queue } = useMcpConfirmStore.getState();
    expect(current).not.toBeNull();
    expect([current, ...queue].every((item) => item?.previewPending !== true)).toBe(true);
  });

describe("useMcpBridge", () => {
  let manifestHandler: ((requestId: string) => void) | undefined;
  let dispatchHandler:
    | ((payload: {
        requestId: string;
        actionId: string;
        args?: unknown;
        confirmed?: boolean;
        context?: Record<string, unknown>;
        callerInfo?: { token4LastChars: string; userAgent: string };
        sessionOrigin?: "help" | "external";
        offerSessionApproval?: boolean;
        approvalOnly?: boolean;
        approvalReason?: "above-tier" | "protected-close";
        hostPreview?: { subject?: string; lines: string[] };
        authorization?: "tier" | "user" | "session-grant" | "native-grant" | "skip-preference";
        requester?:
          | { kind: "pane"; terminalId: string }
          | { kind: "assistant"; helpSessionId: string };
        delegationOffer?: { label: string; detail: string; switchesMode?: true };
        dispatchDeadlineAt?: number;
        actionsListWalk?: boolean;
        inputPrincipal?: string;
        callerOrigin?: "global-assistant";
      }) => void | Promise<void>)
    | undefined;
  let cleanupManifest: ReturnType<typeof vi.fn>;
  let cleanupDispatch: ReturnType<typeof vi.fn>;
  let sendGetManifestResponse: ReturnType<typeof vi.fn>;
  let sendDispatchActionResponse: ReturnType<typeof vi.fn>;
  let holdDispatch: ReturnType<typeof vi.fn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no fresh preview → the off-critical-path fetch is a no-op, so
    // the confirmation-flow tests are unaffected by the #11343 preview change.
    mocks.buildPreview.mockResolvedValue(null);
    mocks.worktrees.clear();
    mocks.viewStoreThrows = false;
    mocks.panelsById = {};
    mocks.getContext.mockReturnValue({});
    mocks.buildGitPreview.mockResolvedValue({
      branch: "main",
      destination: { remote: "origin", branch: "main" },
      pullSource: { remote: "origin", branch: "main" },
      commits: [],
      pushReview: MAIN_PUSH_REVIEW,
    });
    __resetMcpConfirmStoreForTesting();
    manifestHandler = undefined;
    dispatchHandler = undefined;
    cleanupManifest = vi.fn();
    cleanupDispatch = vi.fn();
    sendGetManifestResponse = vi.fn();
    sendDispatchActionResponse = vi.fn();
    // Main as it holds a live call: every phase granted its full time.
    holdDispatch = vi.fn(async ({ phase }: { phase: "queued" | "shown" | "approved" }) => ({
      held: true,
      remainingMs: HOLD_GRANTS_MS[phase],
    }));
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    Object.defineProperty(window, "electron", {
      configurable: true,
      writable: true,
      value: {
        mcpBridge: {
          onGetManifestRequest: (callback: (requestId: string) => void) => {
            manifestHandler = callback;
            return cleanupManifest;
          },
          sendGetManifestResponse,
          onDispatchActionRequest: (
            callback: (payload: {
              requestId: string;
              actionId: string;
              args?: unknown;
              confirmed?: boolean;
              context?: Record<string, unknown>;
              callerInfo?: { token4LastChars: string; userAgent: string };
            }) => void | Promise<void>
          ) => {
            dispatchHandler = callback;
            return cleanupDispatch;
          },
          sendDispatchActionResponse,
        },
        mcpServer: { holdDispatch },
      },
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    __resetMcpConfirmStoreForTesting();
    resetWorktreeSnapshotSyncForTesting();
  });

  it("returns the current action manifest and falls back to an empty manifest on failure", () => {
    mocks.listForTransfer.mockReturnValueOnce([safeManifestEntry()]);

    renderHook(() => useMcpBridge());

    manifestHandler?.("req-1");
    expect(sendGetManifestResponse).toHaveBeenCalledWith("req-1", [
      expect.objectContaining({ id: "actions.list" }),
    ]);

    mocks.listForTransfer.mockImplementationOnce(() => {
      throw new Error("manifest exploded");
    });

    manifestHandler?.("req-2");
    expect(sendGetManifestResponse).toHaveBeenCalledWith("req-2", []);
  });

  it("passes main's own actions.list walk to the dispatch, and nothing for any other request (#17036)", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-walk",
      actionId: "actions.list",
      args: { limit: 100 },
      actionsListWalk: true,
    });
    await dispatchHandler?.({
      requestId: "req-plain",
      actionId: "actions.list",
      args: { limit: 100 },
    });

    expect(mocks.dispatch.mock.calls.map(([, , options]) => options.actionsListWalk)).toEqual([
      true,
      undefined,
    ]);
  });

  it("passes on which assistant a terminal write is sent as (#18528)", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-input",
      actionId: "terminal.sendCommand",
      args: { terminalId: "t1", command: "go" },
      inputPrincipal: "abc",
    });

    expect(mocks.dispatch.mock.calls[0]?.[2]).toMatchObject({
      source: "agent",
      inputPrincipal: "abc",
    });
  });

  it("dispatches safe actions immediately without surfacing a confirmation modal", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-safe",
      actionId: "actions.list",
      args: { limit: 10 },
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "actions.list",
      { limit: 10 },
      { source: "agent", confirmed: undefined, dispatchDeadlineAt: expect.any(Number) }
    );
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-safe",
      result: { ok: true, result: { ok: true } },
      confirmationDecision: undefined,
    });
  });

  it("reads the worktree store only once the snapshot in flight has landed (#13348)", async () => {
    // A background view's port is restored and confirmed before its snapshot
    // fetch answers. The pane's id-only worktree was created while the view
    // was cached, so only the landed snapshot can describe it.
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    let landSnapshot: () => void = () => {};
    trackWorktreeSnapshot(
      new Promise<void>((resolve) => {
        landSnapshot = () => {
          mocks.worktrees.set("wt-new", { id: "wt-new", name: "new", path: "/repo/new" });
          resolve();
        };
      })
    );

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-sync",
      actionId: "files.search",
      args: { query: "x" },
      context: { projectId: "p1", activeWorktreeId: "wt-new" },
      sessionOrigin: "external",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.dispatch).not.toHaveBeenCalled();

    landSnapshot();
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "files.search",
      { query: "x" },
      {
        source: "agent",
        dispatchDeadlineAt: expect.any(Number),
        confirmed: undefined,
        contextOverride: expect.objectContaining({
          activeWorktreeId: "wt-new",
          activeWorktreePath: "/repo/new",
        }),
      }
    );
  });

  it("runs nothing once the bridge is torn down during the snapshot wait", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    let landSnapshot: () => void = () => {};
    trackWorktreeSnapshot(
      new Promise<void>((resolve) => {
        landSnapshot = resolve;
      })
    );

    const { unmount } = renderHook(() => useMcpBridge());
    const dispatched = dispatchHandler?.({ requestId: "req-gone", actionId: "actions.list" });
    unmount();
    landSnapshot();
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).not.toHaveBeenCalled();
  });

  it("stops waiting on a snapshot that never lands, and still runs the action", async () => {
    // Its associations read has no deadline; running on the map the view has
    // beats running after main has already reported the call as timed out.
    vi.useFakeTimers();
    try {
      mocks.get.mockReturnValue(safeManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      trackWorktreeSnapshot(new Promise<void>(() => {}));

      renderHook(() => useMcpBridge());
      const dispatched = dispatchHandler?.({ requestId: "req-stuck", actionId: "actions.list" });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(mocks.dispatch).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      await dispatched;
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards the bound provision-time context as contextOverride (#8317)", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const boundContext = { focusedWorktreeId: "wt-7", focusedTerminalId: "term-2" };
    await dispatchHandler?.({
      requestId: "req-ctx",
      actionId: "terminal.inject",
      args: { text: "ls" },
      context: boundContext,
    });

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "terminal.inject",
      { text: "ls" },
      {
        source: "agent",
        confirmed: undefined,
        contextOverride: boundContext,
        dispatchDeadlineAt: expect.any(Number),
      }
    );
  });

  it("describes an agent pane's id-only worktree from this view's store before dispatch (#12486)", async () => {
    // The pane's launch snapshot pins its worktree by id, because at launch the
    // store may not have loaded it yet. By dispatch time it has.
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-pane", {
      id: "wt-pane",
      name: "pane",
      path: "/repo/pane",
      branch: "feature/pane",
      isMainWorktree: false,
    });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-pane",
      actionId: "files.search",
      args: { query: "x" },
      context: { projectId: "p1", activeWorktreeId: "wt-pane", focusedTerminalId: "pane-1" },
      sessionOrigin: "external",
    });

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "files.search",
      { query: "x" },
      {
        source: "agent",
        dispatchDeadlineAt: expect.any(Number),
        confirmed: undefined,
        contextOverride: {
          projectId: "p1",
          activeWorktreeId: "wt-pane",
          activeWorktreeName: "pane",
          activeWorktreePath: "/repo/pane",
          activeWorktreeBranch: "feature/pane",
          activeWorktreeIsMain: false,
          focusedTerminalId: "pane-1",
        },
      }
    );
  });

  it("replays a help snapshot exactly as captured, even one missing its worktree's path", async () => {
    // Describing the worktree is for agent panes, whose snapshot pins an id
    // on purpose. An assistant's snapshot is replayed as the user left it.
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-pane", { id: "wt-pane", name: "pane", path: "/repo/pane" });

    renderHook(() => useMcpBridge());

    const snapshot = { projectId: "p1", activeWorktreeId: "wt-pane" };
    await dispatchHandler?.({
      requestId: "req-help",
      actionId: "files.search",
      args: { query: "x" },
      context: snapshot,
      sessionOrigin: "help",
    });

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "files.search",
      { query: "x" },
      {
        source: "agent",
        confirmed: undefined,
        contextOverride: snapshot,
        hostCallerOrigin: "assistant",
        dispatchDeadlineAt: expect.any(Number),
      }
    );
  });

  it("passes contextOverride: undefined for unpinned dispatch — live context preserved (#8317)", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-no-ctx",
      actionId: "actions.list",
      args: { limit: 3 },
    });

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "actions.list",
      { limit: 3 },
      {
        source: "agent",
        confirmed: undefined,
        contextOverride: undefined,
        dispatchDeadlineAt: expect.any(Number),
      }
    );
  });

  it("suppresses create-time panel focus while an MCP action dispatch is in flight", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockImplementation(async () => {
      expect(isMcpSpawnFocusSuppressed()).toBe(true);
      return { ok: true, result: { ok: true } };
    });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-focus-scope",
      actionId: "actions.list",
      args: { limit: 5 },
    });

    expect(isMcpSpawnFocusSuppressed()).toBe(false);
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-focus-scope",
      result: { ok: true, result: { ok: true } },
      confirmationDecision: undefined,
    });
  });

  it("queues a confirm-class dispatch and only forwards it after user approval", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-confirm",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending).not.toBeNull();
    expect(pending?.actionTitle).toBe("Delete Worktree");
    expect(pending?.danger).toBe("confirm");
    expect(pending?.argsSummary).toContain("wt-1");
    // This manifest entry carries no dangerRationale, so the conditional spread
    // must omit the property entirely (not set it to undefined).
    expect(pending).not.toHaveProperty("dangerRationale");
    expect(mocks.dispatch).not.toHaveBeenCalled();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    // The person answered the dialog for this dispatch (#16751).
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "worktree.delete",
      { worktreeId: "wt-1" },
      {
        source: "agent",
        confirmed: true,
        hostPersonApproved: true,
        dispatchDeadlineAt: expect.any(Number),
      }
    );
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-confirm",
      result: { ok: true, result: { ok: true } },
      confirmationDecision: "approved",
    });
  });

  // #18153: the global Assistant's relayed call is external, so its confirm-class
  // dispatch waits on this view's dialog like any other, and only an answered
  // dialog reaches the action as the person's approval.
  it.each(["approved", "rejected"] as const)(
    "asks before running the global Assistant's confirm-class call, %s",
    async (decision) => {
      mocks.get.mockReturnValue(
        confirmManifestEntry({
          id: "acme.stages.resume" as ActionManifestEntry["id"],
          title: "Resume stage",
        })
      );
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: `req-global-${decision}`,
        actionId: "acme.stages.resume",
        args: { stageId: "s1" },
        confirmed: false,
        sessionOrigin: "external",
        callerOrigin: "global-assistant",
      });

      await Promise.resolve();
      expect(useMcpConfirmStore.getState().current).not.toBeNull();
      expect(mocks.dispatch).not.toHaveBeenCalled();

      useMcpConfirmStore.getState().resolveCurrent(decision);
      await dispatched;

      if (decision === "rejected") {
        expect(mocks.dispatch).not.toHaveBeenCalled();
        // The caller hears the refusal now rather than waiting out its deadline.
        expect(sendDispatchActionResponse).toHaveBeenCalledWith(
          expect.objectContaining({
            requestId: "req-global-rejected",
            confirmationDecision: "rejected",
          })
        );
        return;
      }
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
      expect(mocks.dispatch).toHaveBeenCalledWith(
        "acme.stages.resume",
        { stageId: "s1" },
        {
          source: "agent",
          confirmed: true,
          hostCallerOrigin: "global-assistant",
          hostPersonApproved: true,
          dispatchDeadlineAt: expect.any(Number),
        }
      );
    }
  );

  it("threads the action's dangerRationale into the confirm store so the dialog can show it (#11342)", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({
        dangerRationale: "Permanently removes the worktree directory and uncommitted changes.",
      })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-rationale",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.dangerRationale).toBe(
      "Permanently removes the worktree directory and uncommitted changes."
    );

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
  });

  it("forwards the requesting-bearer identity into the confirm store (#9157)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const callerInfo = { token4LastChars: "1234", userAgent: "Claude Code" };
    const dispatched = dispatchHandler?.({
      requestId: "req-caller",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
      callerInfo,
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.callerInfo).toEqual(callerInfo);

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
  });

  it("preserves the bound context across the confirmation wait (#8317)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const boundContext = { focusedWorktreeId: "wt-confirm" };
    const dispatched = dispatchHandler?.({
      requestId: "req-confirm-ctx",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
      context: boundContext,
    });

    await Promise.resolve();
    expect(mocks.dispatch).not.toHaveBeenCalled();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    // contextOverride must be the value captured in the handler closure,
    // not re-read from live state after the modal await resolved.
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "worktree.delete",
      { worktreeId: "wt-1" },
      {
        source: "agent",
        confirmed: true,
        contextOverride: boundContext,
        hostPersonApproved: true,
        dispatchDeadlineAt: expect.any(Number),
      }
    );
  });

  // #12118: the two forge writes that publish something nobody can retract now
  // raise the confirm — and the only surface an agent's approver sees is this
  // modal, so the body has to reach it as content rather than as the redacted
  // `<string: N chars>` the arguments disclosure shows.
  it("previews the authored issue content and pins the worktree it resolved (#12118)", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({
        id: "forge.createIssue",
        name: "forge.createIssue",
        title: "Create Issue",
        category: "forge",
      })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/repo/active" });

    renderHook(() => useMcpBridge());

    const body = `The reporter said:\n${"z".repeat(120)}`;
    const dispatched = dispatchHandler?.({
      requestId: "req-create-issue",
      actionId: "forge.createIssue",
      args: { title: "Crash on startup", body, labels: ["bug"] },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.preview).toBeDefined();
    });
    const current = useMcpConfirmStore.getState().current;
    expect(current?.previewTitle).toBe("Issue to be filed");
    const previewText = (current?.preview ?? []).join("\n");
    expect(previewText).toContain("Worktree: /repo/active");
    expect(previewText).toContain("Crash on startup");
    expect(previewText).toContain(body.split("\n")[1]);
    // The disclosure the approver would otherwise have relied on hides exactly
    // the part the preview now shows.
    expect(current?.argsSummary).not.toContain("zzz");

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    // The approved dispatch is pinned to the worktree the card named, so a
    // worktree switch during the modal cannot redirect the filing.
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "forge.createIssue",
      expect.objectContaining({ title: "Crash on startup", cwd: "/repo/active" }),
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  it("returns USER_REJECTED without ever calling actionService.dispatch when the user cancels", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-reject",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-2" },
    });

    await Promise.resolve();
    useMcpConfirmStore.getState().resolveCurrent("rejected");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-reject",
      result: {
        ok: false,
        error: {
          code: "USER_REJECTED",
          message: expect.stringContaining("rejected"),
        },
      },
      confirmationDecision: "rejected",
    });
  });

  // #12692: an agent pane above its tier is asked about, not refused. Main
  // runs the call itself once approved, so the bridge only reports back.
  it("asks about an approval-only request whatever its danger, and never dispatches", async () => {
    mocks.get.mockReturnValue(safeManifestEntry({ id: "git.push", title: "Push" }));

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-ask",
      actionId: "git.push",
      args: {},
      sessionOrigin: "external",
      offerSessionApproval: true,
      approvalOnly: true,
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending?.approvalReason).toBe("above-tier");
    expect(pending?.offerSessionApproval).toBe(true);

    useMcpConfirmStore.getState().resolveCurrent("approved", undefined, "session");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledTimes(1);
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-ask",
      result: { ok: true, result: null },
      confirmationDecision: "approved",
      approvalScope: "session",
    });
    // Main runs this call itself on the answer, so nothing here claims a run (#14989).
    expect(holdDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "approved" }));
  });

  // #16752: main's own assistant's question about another machine's call, with
  // the hand-over main settled; the view reports the tick, main writes it.
  it("puts main's hand-over offer in the dialog and reports the tick beside the approval", async () => {
    mocks.get.mockReturnValue(safeManifestEntry({ id: "host.settings", title: "Change settings" }));
    const offer = { label: "Change a host's settings", detail: "Only as previewed" };

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-hand-over",
      actionId: "host.settings",
      args: {},
      sessionOrigin: "external",
      approvalOnly: true,
      hostPreview: { lines: ["Canopy: unset → on"] },
      delegationOffer: offer,
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.delegationOffer).toEqual(offer);

    useMcpConfirmStore.getState().resolveCurrent("approved", undefined, "delegate");
    await dispatched;

    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-hand-over",
      result: { ok: true, result: null },
      confirmationDecision: "approved",
      approvalScope: "delegate",
    });
  });

  // #14992: the dialog names the pane that asked, as this view names it when
  // the question arrives, including a pane whose tool can't take a session
  // grant and so arrives without the session offer.
  it("names the requesting pane from this view's stores when the question arrives", async () => {
    mocks.get.mockReturnValue(safeManifestEntry({ id: "git.push", title: "Push" }));
    mocks.worktrees.set("wt-2", { branch: "feature/auth", name: "auth" });
    mocks.panelsById = {
      "t-own": {
        id: "t-own",
        title: "Worker",
        worktreeId: "wt-2",
        detectedAgentId: "claude",
        location: "grid",
      },
    };

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-named",
      actionId: "git.push",
      args: {},
      sessionOrigin: "external",
      approvalOnly: true,
      requester: { kind: "pane", terminalId: "t-own" },
    });

    await Promise.resolve();
    // Renamed while queued: the request still says who asked when it asked.
    mocks.panelsById = { "t-own": { id: "t-own", title: "Renamed", location: "grid" } };
    expect(useMcpConfirmStore.getState().current?.requester).toEqual({
      identity: { kind: "pane", terminalId: "t-own" },
      name: "Worker",
      kindLabel: "Claude",
      worktreeId: "wt-2",
      worktreeName: "feature/auth",
    });

    useMcpConfirmStore.getState().resolveCurrent("rejected");
    await dispatched;
  });

  it("reports a declined approval-only request as USER_REJECTED", async () => {
    mocks.get.mockReturnValue(safeManifestEntry({ id: "git.push", title: "Push" }));

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-ask-no",
      actionId: "git.push",
      args: {},
      approvalOnly: true,
    });

    await Promise.resolve();
    useMcpConfirmStore.getState().resolveCurrent("rejected");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-ask-no",
        result: expect.objectContaining({ ok: false }),
        confirmationDecision: "rejected",
      })
    );
  });

  // #13501: a host with no view of its own asks about a call it runs itself,
  // with its own preview; this view's stores know nothing of that host.
  it("shows a host's own preview of a call it runs itself, building none here", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry({ id: "worktree.delete", title: "Delete" }));

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-host",
      actionId: "worktree.delete",
      args: { worktreeId: "/host/wt" },
      sessionOrigin: "external",
      callerInfo: { token4LastChars: "", userAgent: 'Your assistant, through host "studio-01"' },
      approvalOnly: true,
      hostPreview: { subject: "feature/thing", lines: ["No uncommitted changes."] },
      // Nothing of that host's is here to name, whatever the payload says.
      requester: { kind: "pane", terminalId: "t-host" },
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending?.requester).toBeUndefined();
    expect(pending?.preview).toEqual(["No uncommitted changes."]);
    expect(pending?.subject).toBe("feature/thing");
    expect(pending?.previewPending).toBe(false);
    expect(pending?.approvalReason).toBeUndefined();
    expect(pending?.callerInfo?.userAgent).toContain("studio-01");
    expect(mocks.buildPreview).not.toHaveBeenCalled();
    // That host's lines already carry its plugins' notes (#13805); this view's
    // plugins know nothing of its worktree.
    expect(pending?.worktreeDeleteNotesTargetId).toBeUndefined();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-host",
      result: { ok: true, result: null },
      confirmationDecision: "approved",
    });
  });

  // #12881: the assistant closing panels it did not open is asked about as a
  // checklist, and the rows left checked go back to main to close.
  it("puts an assistant close to the user as a checklist and reports the rows kept", async () => {
    mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.closeMany", title: "Close" }));
    mocks.panelsById = {
      p1: { id: "p1", title: "claude", detectedAgentId: "claude", agentState: "working" },
      p2: { id: "p2", title: "zsh" },
    };

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-close",
      actionId: "terminal.closeMany",
      args: { terminalIds: ["p1", "p2"] },
      sessionOrigin: "help",
      approvalOnly: true,
      approvalReason: "protected-close",
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending?.approvalReason).toBe("protected-close");
    expect(pending?.danger).toBe("confirm");
    expect(pending?.dangerRationale).toBe(PROTECTED_CLOSE_RATIONALE);
    expect(pending?.selectableTargets?.map((t) => t.id)).toEqual(["p1", "p2"]);
    expect(pending?.selectionConfirmLabel?.verb).toBe("Close");

    useMcpConfirmStore.getState().resolveCurrent("approved", ["p2"]);
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-close",
      result: { ok: true, result: { selectedTargetIds: ["p2"] } },
      confirmationDecision: "approved",
    });
  });

  // #18176: a close of a panel this view doesn't have answers what the close
  // itself would, instead of asking the person about a panel that isn't there.
  it.each(["terminal-does-not-exist-052", "constructor"])(
    "answers an assistant close of '%s', which no panel here has, as a miss without asking",
    async (terminalId) => {
      beginPanelRestore()();
      mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.close", title: "Close panel" }));
      mocks.panelsById = { p1: { id: "p1", title: "zsh" } };

      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-close-missing",
        actionId: "terminal.close",
        args: { terminalIds: [terminalId] },
        sessionOrigin: "help",
        approvalOnly: true,
        approvalReason: "protected-close",
        requester: { kind: "assistant", helpSessionId: "help-1" },
      });

      await Promise.resolve();
      expect(useMcpConfirmStore.getState().current).toBeNull();
      await dispatched;

      expect(useMcpConfirmStore.getState().current).toBeNull();
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(holdDispatch).not.toHaveBeenCalled();
      expect(sendDispatchActionResponse).toHaveBeenCalledTimes(1);
      expect(sendDispatchActionResponse).toHaveBeenCalledWith({
        requestId: "req-close-missing",
        result: {
          ok: false,
          error: {
            code: "EXECUTION_ERROR",
            message: `terminal.close: no panel with id "${terminalId}" — pass an \`id\` from the terminal listing.`,
          },
        },
      });
    }
  );

  it.each([
    ["a browser panel", { id: "browser-1", title: "Docs", kind: "browser" }],
    ["a trashed panel", { id: "browser-1", title: "Docs", kind: "browser", location: "trash" }],
  ])("asks about an assistant close of %s this view has", async (_label, panel) => {
    beginPanelRestore()();
    mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.close", title: "Close panel" }));
    mocks.panelsById = { "browser-1": panel };

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-close-present",
      actionId: "terminal.close",
      args: { terminalIds: ["browser-1"] },
      sessionOrigin: "help",
      approvalOnly: true,
      approvalReason: "protected-close",
      requester: { kind: "assistant", helpSessionId: "help-1" },
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending?.approvalReason).toBe("protected-close");
    expect(pending?.selectableTargets?.map((t) => t.id)).toEqual(["browser-1"]);

    useMcpConfirmStore.getState().resolveCurrent("approved", ["browser-1"]);
    await dispatched;

    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-close-present",
      result: { ok: true, result: { selectedTargetIds: ["browser-1"] } },
      confirmationDecision: "approved",
    });
  });

  // A window that just took an assistant over is up before its panels are,
  // so an id it hasn't put back yet waits for the person as it always has.
  it("still asks about a panel this view hasn't restored yet", async () => {
    beginPanelRestore()();
    onTestFinished(beginPanelRestore());
    mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.close", title: "Close panel" }));

    renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-close-restoring",
      actionId: "terminal.close",
      args: { terminalIds: ["terminal-restoring"] },
      sessionOrigin: "help",
      approvalOnly: true,
      approvalReason: "protected-close",
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.selectableTargets?.map((t) => t.id)).toEqual([
      "terminal-restoring",
    ]);
    expect(sendDispatchActionResponse).not.toHaveBeenCalled();
  });

  it.each([
    ["an above-tier approval with no reason", undefined, { terminalIds: ["gone"] }],
    ["an above-tier approval", "above-tier" as const, { terminalIds: ["gone"] }],
    [
      "a protected close whose ids don't parse",
      "protected-close" as const,
      { terminalIds: ["gone", 42] },
    ],
  ])("leaves %s of a missing panel to its dialog", async (_label, approvalReason, args) => {
    beginPanelRestore()();
    mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.close", title: "Close panel" }));

    renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-close-other",
      actionId: "terminal.close",
      args,
      sessionOrigin: "help",
      approvalOnly: true,
      ...(approvalReason !== undefined ? { approvalReason } : {}),
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-close-other");
    expect(sendDispatchActionResponse).not.toHaveBeenCalled();
  });

  // A batch keeps its one checklist over every id it named: the rows the
  // person leaves checked close, and a missing one answers per item.
  it("still asks about a one-panel closeMany whose panel this view doesn't have", async () => {
    beginPanelRestore()();
    mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.closeMany", title: "Close" }));

    renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-close-many-missing",
      actionId: "terminal.closeMany",
      args: { terminalIds: ["gone"] },
      sessionOrigin: "help",
      approvalOnly: true,
      approvalReason: "protected-close",
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.selectableTargets?.map((t) => t.id)).toEqual([
      "gone",
    ]);
  });

  it("keeps an above-tier close as a plain approval, without the close checklist", async () => {
    mocks.get.mockReturnValue(safeManifestEntry({ id: "terminal.closeMany", title: "Close" }));

    renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-above-close",
      actionId: "terminal.closeMany",
      args: { terminalIds: ["p1"] },
      sessionOrigin: "external",
      approvalOnly: true,
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending?.approvalReason).toBe("above-tier");
    expect(pending?.selectableTargets).toBeUndefined();
    expect(pending?.dangerRationale).toBeUndefined();
  });

  it("refuses an approval-only request for an action this view does not know", async () => {
    mocks.get.mockReturnValue(null);

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-ask-unknown",
      actionId: "no.such.action",
      args: {},
      approvalOnly: true,
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-ask-unknown",
      result: { ok: false, error: expect.objectContaining({ code: "NOT_FOUND" }) },
    });
  });

  it("does not offer the session scope for a tool whose dialog picks its targets", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry({ id: "terminal.killBatch" }));

    renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-no-offer",
      actionId: "terminal.killBatch",
      args: { terminalIds: ["t1"] },
      offerSessionApproval: true,
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.offerSessionApproval).toBeUndefined();
  });

  it("reports a session-scoped approval of an ordinary confirm dialog back to main", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-confirm-session",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
      offerSessionApproval: true,
    });

    await Promise.resolve();
    useMcpConfirmStore.getState().resolveCurrent("approved", undefined, "session");
    await dispatched;

    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-confirm-session",
      result: { ok: true, result: { ok: true } },
      confirmationDecision: "approved",
      approvalScope: "session",
    });
  });

  it("returns CONFIRMATION_TIMEOUT when the modal ages out without a decision", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-timeout",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-3" },
    });

    await Promise.resolve();
    useMcpConfirmStore.getState().resolveCurrent("timeout");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-timeout",
      result: {
        ok: false,
        error: {
          code: "CONFIRMATION_TIMEOUT",
          message: expect.stringContaining("timed out"),
        },
      },
      confirmationDecision: "timeout",
    });
  });

  it("skips the modal when the dispatch arrives pre-authorized by a host grant (confirmed=true)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-pre-confirmed",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-4" },
      confirmed: true,
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "worktree.delete",
      { worktreeId: "wt-4" },
      { source: "agent", confirmed: true, dispatchDeadlineAt: expect.any(Number) }
    );
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-pre-confirmed",
      result: { ok: true, result: { ok: true } },
      confirmationDecision: undefined,
    });
  });

  it("names the Assistant but no person's approval for a call Never ask let through (#16751)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-never-ask",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-4" },
      confirmed: true,
      authorization: "skip-preference",
      sessionOrigin: "help",
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "worktree.delete",
      { worktreeId: "wt-4" },
      {
        source: "agent",
        confirmed: true,
        hostCallerOrigin: "assistant",
        dispatchDeadlineAt: expect.any(Number),
      }
    );
  });

  it("wraps bridge dispatch failures as execution errors", async () => {
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockRejectedValueOnce(new Error("dispatch exploded"));

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-err",
      actionId: "actions.list",
      args: { search: "test" },
    });

    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-err",
      result: {
        ok: false,
        error: {
          code: "EXECUTION_ERROR",
          message: "dispatch exploded",
        },
      },
      confirmationDecision: undefined,
    });
  });

  it("cleans up bridge listeners on unmount", () => {
    const { unmount } = renderHook(() => useMcpBridge());

    unmount();

    expect(cleanupManifest).toHaveBeenCalledTimes(1);
    expect(cleanupDispatch).toHaveBeenCalledTimes(1);
  });

  describe("assistant vs external spawn provenance (#11808)", () => {
    it.each([
      ["help", "assistant"],
      ["external", "mcp"],
    ] as const)(
      "resolves a %s-origin dispatch to spawnedBy: '%s'",
      async (sessionOrigin, expectedSource) => {
        mocks.get.mockReturnValue(safeManifestEntry({ id: "agent.launch", danger: "safe" }));
        mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-origin" } });

        renderHook(() => useMcpBridge());

        await dispatchHandler?.({
          requestId: `req-${sessionOrigin}`,
          actionId: "agent.launch",
          args: { agentId: "claude" },
          sessionOrigin,
        });

        expect(mocks.dispatch).toHaveBeenCalledWith(
          "agent.launch",
          { agentId: "claude", spawnedBy: expectedSource, focusPolicy: "preserve" },
          {
            source: "agent",
            confirmed: undefined,
            ...(sessionOrigin === "help" ? { hostCallerOrigin: "assistant" } : {}),
            dispatchDeadlineAt: expect.any(Number),
          }
        );
      }
    );

    // #18153: main says when this machine's global Assistant asked through
    // host.call; the session itself is external, like any relay.
    it("names the global Assistant to the action when main says it asked", async () => {
      mocks.get.mockReturnValue(safeManifestEntry({ id: "agent.launch", danger: "safe" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-global" } });

      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-global",
        actionId: "agent.launch",
        args: { agentId: "claude" },
        sessionOrigin: "external",
        callerOrigin: "global-assistant",
      });

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "agent.launch",
        expect.anything(),
        expect.objectContaining({ source: "agent", hostCallerOrigin: "global-assistant" })
      );
    });

    it("falls back to 'mcp' when the dispatch carries no origin at all", async () => {
      mocks.get.mockReturnValue(safeManifestEntry({ id: "agent.launch", danger: "safe" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-no-origin" } });

      renderHook(() => useMcpBridge());

      // Nothing type-checks the `webContents.send` side of this channel, so an
      // origin-less payload has to resolve somewhere. It resolves away from
      // assistant provenance: under-claiming is recoverable, mislabelling an
      // external client's spawn as the user's own assistant is not.
      await dispatchHandler?.({
        requestId: "req-origin-absent",
        actionId: "agent.launch",
        args: { agentId: "claude" },
      });

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "agent.launch",
        { agentId: "claude", spawnedBy: "mcp", focusPolicy: "preserve" },
        { source: "agent", confirmed: undefined, dispatchDeadlineAt: expect.any(Number) }
      );
    });

    it("keeps the assistant's provenance across the confirm-gated await", async () => {
      mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", title: "Run Recipe" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-confirm" } });

      renderHook(() => useMcpBridge());

      // A confirm-gated spawn parks on the approval modal for as long as the
      // user takes. Origin is read once, up front, so nothing about that wait
      // can relabel who asked — the risk being a later refactor that re-reads
      // provenance after the await, when the session may be gone.
      const dispatched = dispatchHandler?.({
        requestId: "req-confirm-origin",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
        sessionOrigin: "help",
      });

      await Promise.resolve();
      expect(mocks.dispatch).not.toHaveBeenCalled();

      useMcpConfirmStore.getState().resolveCurrent("approved");
      await dispatched;

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "recipe.run",
        { recipeId: "recipe-1", spawnedBy: "assistant", focusPolicy: "preserve" },
        {
          source: "agent",
          confirmed: true,
          hostCallerOrigin: "assistant",
          hostPersonApproved: true,
          dispatchDeadlineAt: expect.any(Number),
        }
      );
    });

    it("stamps a spawnedBy the real action schema accepts", () => {
      // The bridge writes this field; action argsSchemas validate it. Nothing
      // in the tests above would notice them drifting apart, because they mock
      // `actionService.dispatch` — and the production symptom of a drift is
      // every assistant-launched spawn failing validation before it launches.
      const readSpawnedBy = (args: unknown): unknown =>
        typeof args === "object" && args !== null ? Reflect.get(args, "spawnedBy") : undefined;

      for (const origin of ["help", "external"] as const) {
        const spawnedBy = readSpawnedBy(tagMcpSpawnSource("agent.launch", {}, origin));
        expect(TerminalSpawnSourceSchema.safeParse(spawnedBy).success).toBe(true);
      }
    });

    it("leaves non-spawning actions untouched regardless of origin", async () => {
      mocks.get.mockReturnValue(safeManifestEntry({ id: "actions.list", danger: "safe" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-list-assistant",
        actionId: "actions.list",
        args: { query: "worktree" },
        sessionOrigin: "help",
      });

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "actions.list",
        { query: "worktree" },
        {
          source: "agent",
          confirmed: undefined,
          hostCallerOrigin: "assistant",
          dispatchDeadlineAt: expect.any(Number),
        }
      );
    });
  });

  describe("MCP spawn source tagging (#6959)", () => {
    it("stamps panel-spawning workflow actions so indirect agent launches do not steal focus", async () => {
      mocks.get.mockReturnValue(
        safeManifestEntry({ id: "workflow.startWorkOnIssue", danger: "safe" })
      );
      mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-workflow" } });

      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-workflow",
        actionId: "workflow.startWorkOnIssue",
        args: { issueNumber: 6959, agentId: "claude" },
      });

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "workflow.startWorkOnIssue",
        { issueNumber: 6959, agentId: "claude", spawnedBy: "mcp", focusPolicy: "preserve" },
        { source: "agent", confirmed: undefined, dispatchDeadlineAt: expect.any(Number) }
      );
    });

    it("stamps recipe and terminal creation actions that can create panels from MCP", async () => {
      mocks.get.mockReturnValue(safeManifestEntry({ danger: "safe" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-spawn" } });

      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-recipe",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
      });
      await dispatchHandler?.({
        requestId: "req-terminal-new",
        actionId: "terminal.new",
      });

      expect(mocks.dispatch).toHaveBeenNthCalledWith(
        1,
        "recipe.run",
        { recipeId: "recipe-1", spawnedBy: "mcp", focusPolicy: "preserve" },
        { source: "agent", confirmed: undefined, dispatchDeadlineAt: expect.any(Number) }
      );
      expect(mocks.dispatch).toHaveBeenNthCalledWith(
        2,
        "terminal.new",
        { spawnedBy: "mcp", focusPolicy: "preserve" },
        { source: "agent", confirmed: undefined, dispatchDeadlineAt: expect.any(Number) }
      );
    });

    it("cannot be talked into claiming assistant provenance from an external session", async () => {
      mocks.get.mockReturnValue(safeManifestEntry({ id: "agent.claude", danger: "safe" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { terminalId: "t-spoof" } });

      renderHook(() => useMcpBridge());

      // The session's authenticated origin decides, not the args — otherwise
      // any external client could dress its spawns up as the user's own
      // assistant, which is exactly the confusion #11808 removes.
      await dispatchHandler?.({
        requestId: "req-spoof",
        actionId: "agent.claude",
        args: { spawnedBy: "assistant" },
        sessionOrigin: "external",
      });

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "agent.claude",
        { spawnedBy: "mcp", focusPolicy: "preserve" },
        { source: "agent", confirmed: undefined, dispatchDeadlineAt: expect.any(Number) }
      );
    });
  });

  it("drops in-flight confirmations from the store on unmount and never sends a late response", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());

    const { unmount } = renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-late",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-late" },
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-late");

    unmount();
    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(useMcpConfirmStore.getState().queue).toHaveLength(0);

    // resolveCurrent is now a no-op (nothing visible) and the resolver was
    // dropped, so no response is ever sent — main's 30s dispatch timer
    // handles the orphaned pending entry.
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await Promise.resolve();
    await Promise.resolve();

    expect(sendDispatchActionResponse).not.toHaveBeenCalled();
  });

  it("surfaces the fresh changed-file preview into the confirm store for worktree.delete (#11343)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 1,
      untrackedFileCount: 0,
      hasTrackedChanges: true,
      hasUntrackedFiles: false,
      changes: [{ path: "src/app.ts", status: "modified", insertions: null, deletions: null }],
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-preview",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
    });

    // Modal is enqueued immediately — the preview fetch runs off the critical
    // path, so `current` is set (with approval gated) before the preview lands.
    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-preview");
    expect(useMcpConfirmStore.getState().current?.previewPending).toBe(true);
    // Plugin notes (#13805) are asked by the dialog for the worktree the delete
    // names, and never hold the approval the preview gates.
    expect(useMcpConfirmStore.getState().current?.worktreeDeleteNotesTargetId).toBe("wt-1");

    // The fresh preview patches the pending item in place and re-enables
    // approval once it resolves.
    await vi.waitFor(() => {
      expect(mocks.buildPreview).toHaveBeenCalledWith("wt-1");
      const current = useMcpConfirmStore.getState().current;
      expect(current?.previewPending).toBe(false);
      expect(current?.preview?.[0]).toContain("1 uncommitted tracked file");
      expect(current?.preview).toContain("  M src/app.ts");
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
  });

  it("puts the D3 typed-name gate on an agent's force delete of a dirty worktree (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "feature-x",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 1,
      untrackedFileCount: 0,
      hasTrackedChanges: true,
      hasUntrackedFiles: false,
      changes: [{ path: "src/app.ts", status: "modified", insertions: null, deletions: null }],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-gate",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      const current = useMcpConfirmStore.getState().current;
      expect(current?.previewPending).toBe(false);
      // The name is the worktree's own, from the renderer's store — nothing in
      // `args` named it, and nothing in `args` could have.
      expect(current?.typedNameTarget).toBe("feature/x");
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });

  describe("an agent's delete the host refuses outright (#16436)", () => {
    const dirty = {
      trackedChangeCount: 1,
      untrackedFileCount: 0,
      hasTrackedChanges: true,
      hasUntrackedFiles: false,
      changes: [{ path: "src/app.ts", status: "modified", insertions: null, deletions: null }],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    };
    const held = {
      ...dirty,
      submodules: {
        status: "verified",
        risk: emptySubmoduleRisk({
          atRiskCommits: [{ oid: "a1b2c3d4e5f6", subject: "Vendored fix" }],
        }),
      },
    };

    beforeEach(() => {
      mocks.get.mockReturnValue(confirmManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      mocks.worktrees.set("wt-1", {
        id: "wt-1",
        path: "/repo/wt-1",
        name: "feature-x",
        branch: "feature/x",
        isCurrent: false,
        isMainWorktree: false,
      });
    });

    it("holds it unapprovable, and a Retry that finds it cleared puts the real gate up", async () => {
      // Pushed between the two reads: the re-check finds a dirty tree whose
      // force delete is D3, and the dispatch-time re-check finds the same.
      mocks.buildPreview.mockResolvedValueOnce(held).mockResolvedValue(dirty);
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-held",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1", force: true },
      });

      await vi.waitFor(() => {
        const current = useMcpConfirmStore.getState().current;
        expect(current?.previewPending).toBe(false);
        expect(current?.worktreeDeleteBlock).toBe("at-risk-commits");
      });
      expect(useMcpConfirmStore.getState().current?.previewRetryable).toBe(true);
      expect(useMcpConfirmStore.getState().current?.typedNameTarget).toBeUndefined();

      useMcpConfirmStore.getState().resolveCurrent("approved");
      await Promise.resolve();
      expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-held");
      expect(mocks.dispatch).not.toHaveBeenCalled();

      useMcpConfirmStore.getState().retryPreview("req-held");
      await vi.waitFor(() => {
        const current = useMcpConfirmStore.getState().current;
        expect(current?.previewPending).toBe(false);
        expect(current?.worktreeDeleteBlock).toBeUndefined();
        expect(current?.typedNameTarget).toBe("feature/x");
      });

      // The approval carries the name the re-check put up, so the
      // dispatch-time re-check, which wants the same name, lets it run.
      useMcpConfirmStore.getState().resolveCurrent("approved");
      await dispatched;
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    });

    it("keeps the refusal when the Retry itself fails", async () => {
      mocks.buildPreview.mockResolvedValue(held);
      renderHook(() => useMcpBridge());

      void dispatchHandler?.({
        requestId: "req-held",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1" },
      });
      await vi.waitFor(() => {
        expect(useMcpConfirmStore.getState().current?.worktreeDeleteBlock).toBe("at-risk-commits");
      });

      const shown = useMcpConfirmStore.getState().current?.preview;
      expect(shown).toContain("  a1b2c3d Vendored fix");

      mocks.teardownPreview.mockRejectedValueOnce(new Error("port gone"));
      useMcpConfirmStore.getState().retryPreview("req-held");
      await vi.waitFor(() => {
        expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
      });
      expect(useMcpConfirmStore.getState().current?.worktreeDeleteBlock).toBe("at-risk-commits");
      expect(useMcpConfirmStore.getState().current?.preview).toEqual(shown);
      expect(mocks.buildPreview).toHaveBeenCalledTimes(2);

      useMcpConfirmStore.getState().resolveCurrent("rejected");
    });

    it("never takes its approval evidence from a fetch that lands after the answer", async () => {
      // The dialog holds approval while the fetch reads; this is the answer
      // arriving anyway. The late fetch puts up a gate nobody typed, and the
      // approval must not be taken as covering it.
      let land: (preview: unknown) => void = () => {};
      mocks.buildPreview
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              land = resolve;
            })
        )
        .mockResolvedValue(dirty);
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-late",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1", force: true },
      });
      await vi.waitFor(() => {
        expect(useMcpConfirmStore.getState().current?.previewPending).toBe(true);
      });

      useMcpConfirmStore.getState().resolveCurrent("approved");
      land(dirty);
      await dispatched;

      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(sendDispatchActionResponse).toHaveBeenCalledWith({
        requestId: "req-late",
        result: {
          ok: false,
          error: { code: "CONFIRMATION_REQUIRED", message: expect.stringContaining("feature/x") },
        },
        confirmationDecision: "approved",
      });
    });
  });

  it("leaves a non-force MCP delete ungated and re-checks nothing (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "feature-x",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 5,
      untrackedFileCount: 0,
      hasTrackedChanges: true,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-plain",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    expect(useMcpConfirmStore.getState().current?.typedNameTarget).toBeUndefined();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    // One fetch for the preview, and no second one: a plain delete cannot
    // destroy anything the host does not first refuse, so paying for a
    // pre-dispatch re-check on every one of them buys nothing.
    expect(mocks.buildPreview).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("refuses a force delete whose worktree turned dirty behind the approval (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "feature-x",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    const clean = {
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    };
    // Clean when previewed — so the modal shows no typed-name gate — then an
    // agent writes tracked files while the human is still reading it.
    mocks.buildPreview
      .mockResolvedValueOnce(clean)
      .mockResolvedValue({ ...clean, trackedChangeCount: 2, hasTrackedChanges: true });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-drift",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      const current = useMcpConfirmStore.getState().current;
      expect(current?.previewPending).toBe(false);
      expect(current?.typedNameTarget).toBeUndefined();
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    // The approval was for a D2 delete; the delete on offer is now D3.
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-drift",
      result: {
        ok: false,
        error: {
          code: "CONFIRMATION_REQUIRED",
          message: expect.stringContaining("feature/x"),
        },
      },
      confirmationDecision: "approved",
    });
  });

  it("still dispatches when the pre-dispatch re-check comes back cleaner (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "feature-x",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    const clean = {
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    };
    // Gated as D3 at preview time, committed clean before the click. An
    // approval gated on MORE than the tier now requires is still consent.
    mocks.buildPreview
      .mockResolvedValueOnce({ ...clean, trackedChangeCount: 2, hasTrackedChanges: true })
      .mockResolvedValue(clean);

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-downgrade",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.typedNameTarget).toBe("feature/x");
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("re-reads the worktree identity at dispatch time, not the one it previewed (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "renderer/alpha",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 1,
      untrackedFileCount: 0,
      hasTrackedChanges: true,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-rename",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.typedNameTarget).toBe("renderer/alpha");
    });

    // The branch is renamed while the human is still reading the modal. Typing
    // the old name attested to a worktree that no longer answers to it.
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "renderer/beta",
      isCurrent: false,
      isMainWorktree: false,
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-rename",
      result: {
        ok: false,
        error: {
          code: "CONFIRMATION_REQUIRED",
          message: expect.stringContaining("renderer/beta"),
        },
      },
      confirmationDecision: "approved",
    });
  });

  it("refuses an approved force delete this view can no longer resolve (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    // No worktree record at all: the protected-branch and main-worktree inputs
    // live on it, so the tier is unknowable and a D2 approval cannot cover it.
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-unresolvable",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-unresolvable",
      result: {
        ok: false,
        error: { code: "CONFIRMATION_REQUIRED", message: expect.stringContaining("resolve") },
      },
      confirmationDecision: "approved",
    });
  });

  it("refuses a native grant's force delete that turns out to be D3 (#12115)", async () => {
    // A grant pre-authorises the D2 modal, not the typed-name attestation: it
    // names a tool, ahead of time, with no target or preview in front of the
    // person who issued it. So the granted call gives up `confirmed: true` and
    // raises the confirmation on its own account.
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "main",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-grant",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
      confirmed: true,
    });

    // The grant did not skip the gate: a modal is raised, carrying it.
    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.typedNameTarget).toBe("main");
    });
    expect(mocks.dispatch).not.toHaveBeenCalled();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("runs a force delete under the skip preference without the typed-name gate (#12874)", async () => {
    // Same D3 worktree as the native-grant case above. The skip preference is
    // the user's standing "don't ask", typed name included, so nothing is
    // raised and the delete is dispatched on its pre-confirmation.
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "main",
      isCurrent: false,
      isMainWorktree: false,
    });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-skip",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
      confirmed: true,
      authorization: "skip-preference",
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(mocks.buildPreview).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "worktree.delete",
      expect.objectContaining({ worktreeId: "wt-1", force: true }),
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  it("still demotes a force delete a native grant covered, however it is labelled (#12874)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "main",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-grant-labelled",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
      confirmed: true,
      authorization: "native-grant",
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.typedNameTarget).toBe("main");
    });
    expect(mocks.dispatch).not.toHaveBeenCalled();
    useMcpConfirmStore.getState().resolveCurrent("rejected");
    await dispatched;
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("still honours a native grant for a force delete that is only D2 (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-grant-d2",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
      confirmed: true,
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });

  function cleanForceDeleteTarget() {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });
  }

  it("never acts on an approval main no longer holds the call for (#14989)", async () => {
    cleanForceDeleteTarget();
    // Main dropped this dispatch and told the agent it timed out; running it
    // now would act behind a reported failure.
    holdDispatch.mockImplementation(async ({ phase }: { phase: keyof typeof HOLD_GRANTS_MS }) =>
      phase === "approved" ? { held: false } : { held: true, remainingMs: HOLD_GRANTS_MS[phase] }
    );

    renderHook(() => useMcpBridge());
    const dispatched = dispatchHandler?.({
      requestId: "req-late",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(holdDispatch).toHaveBeenCalledWith({ requestId: "req-late", phase: "approved" });
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-late",
      result: {
        ok: false,
        error: { code: "CONFIRMATION_TIMEOUT", message: expect.stringContaining("nothing ran") },
      },
      confirmationDecision: "timeout",
    });
  });

  it("refuses a force delete when less run is left than its re-check may take (#12115)", async () => {
    cleanForceDeleteTarget();
    // Less run left than the re-check may spend: the delete could start after
    // main's deadline, so the approval is not acted on.
    holdDispatch.mockImplementation(async ({ phase }: { phase: keyof typeof HOLD_GRANTS_MS }) => ({
      held: true,
      remainingMs: phase === "approved" ? 4_000 : HOLD_GRANTS_MS[phase],
    }));

    renderHook(() => useMcpBridge());
    const dispatched = dispatchHandler?.({
      requestId: "req-short-run",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith({
      requestId: "req-short-run",
      result: {
        ok: false,
        error: {
          code: "CONFIRMATION_TIMEOUT",
          message: expect.stringContaining("dispatch deadline"),
        },
      },
      confirmationDecision: "approved",
    });
  });

  it("never starts an approved action once the run main granted has passed (#14989)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    const start = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
    // Main accepts the claim, but this view only reads the answer after the
    // run it granted is over, as a view stalled for that long would.
    holdDispatch.mockImplementation(async ({ phase }: { phase: keyof typeof HOLD_GRANTS_MS }) => {
      if (phase === "approved") elapsed += HOLD_GRANTS_MS.approved;
      return { held: true, remainingMs: HOLD_GRANTS_MS[phase] };
    });

    try {
      renderHook(() => useMcpBridge());
      const dispatched = dispatchHandler?.({
        requestId: "req-stalled",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1" },
      });
      await Promise.resolve();
      useMcpConfirmStore.getState().resolveCurrent("approved");
      await dispatched;

      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(sendDispatchActionResponse).toHaveBeenCalledTimes(1);
      expect(sendDispatchActionResponse).toHaveBeenCalledWith({
        requestId: "req-stalled",
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "CONFIRMATION_TIMEOUT" }),
        }),
        confirmationDecision: "timeout",
      });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("runs an approval given long after the dispatch arrived, once main accepts it (#14989)", async () => {
    cleanForceDeleteTarget();
    const start = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);

    try {
      renderHook(() => useMcpBridge());
      const dispatched = dispatchHandler?.({
        requestId: "req-slow-read",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1", force: true },
      });

      await vi.waitFor(() => {
        expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
      });
      // Far past the plain dispatch deadline: the read came out of the decision
      // window main granted, not out of the run.
      elapsed = 90_000;
      useMcpConfirmStore.getState().resolveCurrent("approved");
      await dispatched;

      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("asks main to hold the call while it waits, with a first deadline from receipt (#14989)", async () => {
    cleanForceDeleteTarget();
    // Main's clock started when it sent the request, so the snapshot wait is
    // time the confirmation no longer has until main grants a hold.
    let landSnapshot: () => void = () => {};
    trackWorktreeSnapshot(
      new Promise<void>((resolve) => {
        landSnapshot = resolve;
      })
    );
    holdDispatch.mockImplementation(() => new Promise(() => {}));
    const start = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);

    try {
      renderHook(() => useMcpBridge());
      void dispatchHandler?.({
        requestId: "req-wait",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1", force: true },
      });

      elapsed = 9_000;
      landSnapshot();
      await vi.waitFor(() => {
        expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-wait");
      });

      expect(useMcpConfirmStore.getState().current?.deadlineAt).toBe(
        start + MCP_DISPATCH_TIMEOUT_MS
      );
      expect(holdDispatch).toHaveBeenCalledWith({ requestId: "req-wait", phase: "queued" });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  describe("dispatch deadline handed to the action (#15648)", () => {
    // Shorter than a fresh 30s from receipt, as a thawed view or a capped
    // remote hold leaves it, and one already gone: either is passed on as sent.
    it.each([
      ["a short", 7_000],
      ["an already passed", -1],
    ])("passes a pre-authorized dispatch %s deadline main sent", async (_label, offsetMs) => {
      mocks.get.mockReturnValue(confirmManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      const sentDeadlineAt = Date.now() + offsetMs;

      renderHook(() => useMcpBridge());
      await dispatchHandler?.({
        requestId: "req-sent-deadline",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-4" },
        confirmed: true,
        dispatchDeadlineAt: sentDeadlineAt,
      });

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "worktree.delete",
        { worktreeId: "wt-4" },
        expect.objectContaining({ dispatchDeadlineAt: sentDeadlineAt })
      );
    });

    it("falls back to 30s from receipt when main sends no deadline", async () => {
      mocks.get.mockReturnValue(safeManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      const start = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => start);

      try {
        renderHook(() => useMcpBridge());
        await dispatchHandler?.({
          requestId: "req-no-deadline",
          actionId: "actions.list",
          args: { limit: 10 },
        });

        expect(mocks.dispatch).toHaveBeenCalledWith(
          "actions.list",
          { limit: 10 },
          expect.objectContaining({ dispatchDeadlineAt: start + MCP_DISPATCH_TIMEOUT_MS })
        );
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
    });

    it("starts a confirmation's first deadline from the one main sent", async () => {
      cleanForceDeleteTarget();
      holdDispatch.mockImplementation(() => new Promise(() => {}));
      const sentDeadlineAt = Date.now() + 12_000;

      renderHook(() => useMcpBridge());
      void dispatchHandler?.({
        requestId: "req-sent-wait",
        actionId: "worktree.delete",
        args: { worktreeId: "wt-1", force: true },
        dispatchDeadlineAt: sentDeadlineAt,
      });

      await vi.waitFor(() => {
        expect(useMcpConfirmStore.getState().current?.deadlineAt).toBe(sentDeadlineAt);
      });
    });

    it("replaces it with the run main granted once an approval is accepted", async () => {
      mocks.get.mockReturnValue(confirmManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      const start = Date.now();
      let elapsed = 0;
      vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
      // A capped call's run is shorter than the plain 30s; that is what counts.
      const grantedRunMs = 7_000;
      holdDispatch.mockImplementation(
        async ({ phase }: { phase: keyof typeof HOLD_GRANTS_MS }) => ({
          held: true,
          remainingMs: phase === "approved" ? grantedRunMs : HOLD_GRANTS_MS[phase],
        })
      );

      try {
        renderHook(() => useMcpBridge());
        const dispatched = dispatchHandler?.({
          requestId: "req-run-deadline",
          actionId: "worktree.delete",
          args: { worktreeId: "wt-1" },
          dispatchDeadlineAt: start + MCP_DISPATCH_TIMEOUT_MS,
        });
        await Promise.resolve();
        // Approved well after the first deadline, inside the window main held.
        elapsed = 80_000;
        useMcpConfirmStore.getState().resolveCurrent("approved");
        await dispatched;

        expect(mocks.dispatch).toHaveBeenCalledWith(
          "worktree.delete",
          { worktreeId: "wt-1" },
          expect.objectContaining({ dispatchDeadlineAt: start + 80_000 + grantedRunMs })
        );
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
    });
  });

  it("drops a teardown-racing force delete without dispatching or answering (#12115)", async () => {
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "wt-1",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
    });
    const clean = {
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      rootPath: "/repo/wt-1",
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    };
    let releaseRecheck: (() => void) | undefined;
    mocks.buildPreview.mockResolvedValueOnce(clean).mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseRecheck = () => resolve(clean);
        })
    );

    const { unmount } = renderHook(() => useMcpBridge());
    const dispatched = dispatchHandler?.({
      requestId: "req-teardown",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1", force: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await vi.waitFor(() => expect(releaseRecheck).toBeTypeOf("function"));

    unmount();
    releaseRecheck?.();
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).not.toHaveBeenCalled();
  });

  it("keeps a generic confirmation when no worktree view store is mounted at all", async () => {
    // `getCurrentViewStore` throws there. Letting it escape would turn a
    // destructive confirmation into an EXECUTION_ERROR — the dispatch would
    // fail instead of asking the user.
    mocks.get.mockReturnValue(confirmManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
    mocks.viewStoreThrows = true;

    renderHook(() => useMcpBridge());
    const dispatched = dispatchHandler?.({
      requestId: "req-noview",
      actionId: "worktree.delete",
      args: { worktreeId: "wt-1" },
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending?.requestId).toBe("req-noview");
    expect(pending).not.toHaveProperty("subject");

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });

  it("previews the branch and local commits for an MCP git.push (#11538)", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.buildGitPreview.mockResolvedValue({
      branch: "feature/x",
      destination: { remote: "origin", branch: "feature/x" },
      pullSource: { remote: "origin", branch: "feature/x" },
      commits: [{ hash: "abcdef1234", message: "Fix the thing", author: "Ada" }],
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-push",
      actionId: "git.push",
      args: { cwd: "/repo" },
    });

    await Promise.resolve();
    // Approval is gated until the human can actually see what would be pushed.
    expect(useMcpConfirmStore.getState().current?.previewPending).toBe(true);
    // The heading travels with the lines — a commit list is not "working tree
    // changes", which is what the dialog hardcoded before this change.
    expect(useMcpConfirmStore.getState().current?.previewTitle).toBe("Branch and local commits");

    await vi.waitFor(() => {
      const current = useMcpConfirmStore.getState().current;
      expect(current?.previewPending).toBe(false);
      expect(current?.preview?.[0]).toBe("Destination: origin/feature/x");
      expect(current?.preview?.[1]).toBe("Branch: feature/x");
      expect(current?.preview?.[2]).toContain("Fix the thing");
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    expect(mocks.buildGitPreview).toHaveBeenCalledWith("/repo", "push");
  });

  // The preview resolves cwd when the modal opens; ActionService would otherwise
  // re-read live context AFTER the wait. Switching worktrees mid-modal would
  // then push a repository the human never previewed (#8725).
  it("dispatches git.push against the previewed cwd even if live context drifts", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/previewed" });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-drift",
      actionId: "git.push",
      args: { setUpstream: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });

    // The user switches worktrees while the modal is open.
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/somewhere-else" });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { setUpstream: true, cwd: "/previewed" },
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  // The approval covers the branch, commit and destination the modal showed,
  // and the push is pinned to them (#15646): an agent committing into the
  // worktree while the modal is open must not ride along under it.
  it("hands git.push the branch, commit and destination the approver was shown", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    const shown = {
      branch: "feature/x",
      headOid: "b".repeat(40),
      destination: { remote: "fork", branch: "feature/x" },
    };
    mocks.buildGitPreview.mockResolvedValue({
      branch: "feature/x",
      destination: shown.destination,
      pullSource: { remote: "origin", branch: "feature/x" },
      commits: [{ hash: "abcdef1234", message: "Fix the thing", author: "Ada" }],
      pushReview: shown,
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-pinned",
      actionId: "git.push",
      args: { cwd: "/repo" },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { cwd: "/repo" },
      expect.objectContaining({
        source: "agent",
        confirmed: true,
        hostApprovedPush: { cwd: "/repo", review: shown },
      })
    );
  });

  // A standing grant previews nothing, so there is no review to pin: it keeps
  // pushing the worktree as it stands, exactly as before.
  it("pins nothing on a pre-granted git.push, which raised no preview", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-granted",
      actionId: "git.push",
      args: { cwd: "/repo" },
      confirmed: true,
    });

    expect(mocks.buildGitPreview).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { cwd: "/repo" },
      expect.objectContaining({ source: "agent", confirmed: true })
    );
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { cwd: "/repo" },
      expect.not.objectContaining({ hostApprovedPush: expect.anything() })
    );
  });

  // Two path spellings that contradict each other can never be valid. They get
  // no preview, and must reach the action's validation to be told so, rather
  // than a refusal that asks for a fresh confirmation which can't help.
  it("lets contradictory path spellings through to validation rather than refusing them", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: false, error: { code: "VALIDATION_ERROR" } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-contradictory",
      actionId: "git.push",
      args: { cwd: "/a", worktreePath: "/b" },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-contradictory");
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.buildGitPreview).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { cwd: "/a", worktreePath: "/b" },
      expect.objectContaining({ source: "agent" })
    );
  });

  // The whole point of #11538 is that nothing can leave a destructive dispatch
  // permanently unapprovable. A failed preview fetch must still clear
  // previewPending and say so, rather than stranding the modal until timeout.
  //
  // The click stays available, but a push approved on a preview that read
  // nothing is refused rather than run (#15646): the approval names no branch,
  // commit or destination, and a push may only publish what one did.
  it("clears previewPending and warns when the git preview fetch fails, then refuses the push", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.buildGitPreview.mockRejectedValue(new Error("git exploded"));

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-fail",
      actionId: "git.push",
      args: { cwd: "/repo" },
    });

    await vi.waitFor(() => {
      const current = useMcpConfirmStore.getState().current;
      expect(current?.previewPending).toBe(false);
      expect(current?.preview?.[0]).toContain("Could not verify");
    });

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-fail",
        confirmationDecision: "approved",
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "CONFIRMATION_REQUIRED" }),
        }),
      })
    );
  });

  it("refuses an approved push whose preview measured no push range", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    // Detached HEAD: nothing to measure, so nothing to pin.
    mocks.buildGitPreview.mockResolvedValue({
      branch: null,
      destination: null,
      pullSource: null,
      commits: [],
      pushReview: null,
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-unmeasured",
      actionId: "git.push",
      args: { cwd: "/repo" },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-unmeasured",
        confirmationDecision: "approved",
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "CONFIRMATION_REQUIRED" }),
        }),
      })
    );
  });

  // A worktree id this view hadn't indexed when the modal opened gets no
  // preview; by the click it may resolve, and the push would then run on a
  // worktree nobody was shown. The approval covers nothing, so it is refused.
  it("refuses an approved push whose worktree only resolved after the modal opened", async () => {
    setWorktreePathIndexAccessor(() => new Map());
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-late-worktree",
      actionId: "git.push",
      args: { worktreeId: "wt-new" },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-late-worktree");
    });
    expect(mocks.buildGitPreview).not.toHaveBeenCalled();
    setWorktreePathIndexAccessor(() => new Map([["wt-new", "/repo/new"]]));
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(sendDispatchActionResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-late-worktree",
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "CONFIRMATION_REQUIRED" }),
        }),
      })
    );
  });

  it("previews and pins git.pullRebase the same way as git.push (#11538)", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({
        id: "git.pullRebase",
        name: "git.pullRebase",
        title: "Pull and rebase",
      })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/previewed" });
    mocks.buildGitPreview.mockResolvedValue({
      branch: "feature/y",
      destination: { remote: "fork", branch: "feature/y" },
      pullSource: { remote: "origin", branch: "feature/y" },
      commits: [{ hash: "1234567890a", message: "Replay me", author: "Cy" }],
    });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-rebase",
      actionId: "git.pullRebase",
      args: {},
    });

    await Promise.resolve();
    expect(useMcpConfirmStore.getState().current?.previewPending).toBe(true);
    expect(useMcpConfirmStore.getState().current?.previewTitle).toBe("Branch and local commits");

    await vi.waitFor(() => {
      const current = useMcpConfirmStore.getState().current;
      expect(current?.previewPending).toBe(false);
      // The upstream it rebases onto, never the fork it pushes to (#11746).
      expect(current?.preview?.[0]).toBe("Rebases onto: origin/feature/y");
      expect(current?.preview?.[1]).toBe("Branch: feature/y");
      expect(current?.preview?.[2]).toContain("Replay me");
    });

    // Live context drifts while the modal is open.
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/elsewhere" });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.buildGitPreview).toHaveBeenCalledWith("/previewed", "pull-rebase");
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.pullRebase",
      { cwd: "/previewed" },
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  // A supplied-but-unusable cwd must reach validation unchanged (#7880).
  it("passes an invalid cwd through untouched rather than repairing it", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: false, error: { code: "VALIDATION_ERROR" } });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/active" });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-badcwd",
      actionId: "git.push",
      args: { cwd: "" },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-badcwd");
    });
    // No preview was promised, so nothing gates approval on one.
    expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    expect(mocks.buildGitPreview).not.toHaveBeenCalled();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { cwd: "" },
      expect.objectContaining({ source: "agent" })
    );
  });

  // Malformed top-level args must reach validation as-is. Synthesizing `{cwd}`
  // over them would manufacture a valid push out of a request that should have
  // been rejected — the same #7880 hazard as repairing an empty cwd string.
  it.each([
    ["null", null],
    ["an array", []],
    ["a string", "nope"],
  ])("passes %s args through cwd pinning untouched", async (label, args) => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: false, error: { code: "VALIDATION_ERROR" } });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/active" });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: `req-malformed-${label}`,
      actionId: "git.push",
      args,
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      args,
      expect.objectContaining({ source: "agent" })
    );
  });

  it("synthesizes only a cwd when args are omitted entirely", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/previewed" });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({ requestId: "req-noargs", actionId: "git.push" });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/elsewhere" });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { cwd: "/previewed" },
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  // The pin used to KEEP every selector the caller sent and merely add `cwd`.
  // That was both weaker and more brittle than it looked: `worktreeId` wins
  // outright in `resolveWorktreeLocation`, so the pinned cwd was never
  // consulted for an id-named dispatch; and an id alongside a DIFFERENT path
  // (which used to dispatch fine, the id winning) tripped the resolver's
  // contradictory-spellings guard once a third spelling was added, failing a
  // dispatch the human had already approved.
  it("replaces every selector spelling with the one canonical previewed cwd", async () => {
    setWorktreePathIndexAccessor(() => new Map([["wt-1", "/repo/one"]]));
    mocks.get.mockReturnValue(
      confirmManifestEntry({ id: "git.push", name: "git.push", title: "Push" })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/active" });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-canonical-pin",
      actionId: "git.push",
      args: { worktreeId: "wt-1", worktreePath: "/somewhere-else", setUpstream: true },
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "git.push",
      { setUpstream: true, cwd: "/repo/one" },
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  it("pins nothing when the forge target could not resolve a repository", async () => {
    mocks.get.mockReturnValue(
      confirmManifestEntry({
        id: "forge.addIssueComment",
        name: "forge.addIssueComment",
        title: "Add Issue Comment",
        category: "forge",
      })
    );
    mocks.dispatch.mockResolvedValue({ ok: true, result: undefined });
    mocks.getContext.mockReturnValue({});

    renderHook(() => useMcpBridge());

    const args = { issueNumber: 4, body: "still broken" };
    const dispatched = dispatchHandler?.({
      requestId: "req-no-pin-forge",
      actionId: "forge.addIssueComment",
      args,
    });

    await vi.waitFor(() => {
      expect(useMcpConfirmStore.getState().current?.previewPending).toBe(false);
    });
    // The content still reached the approver, with the unknown target flagged.
    const preview = (useMcpConfirmStore.getState().current?.preview ?? []).join("\n");
    expect(preview).toContain("still broken");
    expect(preview).toContain("Couldn't identify the repository");

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    // No `cwd: undefined` smuggled in — that would replace a selector the
    // caller might have supplied with a field that fails `.min(1)`.
    expect(mocks.dispatch).toHaveBeenCalledWith(
      "forge.addIssueComment",
      args,
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });
  it("asks ActionService for the danger of THIS dispatch, not the action's static tier (#11860)", () => {
    // The gate is args-conditional: worktree.createWithRecipe is statically
    // "safe" and only becomes confirm when the args name a recipe. If this call
    // ever reverts to the bare `getDispatchMeta(actionId)`, the bridge reads
    // "safe", skips the modal, dispatches unconfirmed, and ActionService returns
    // CONFIRMATION_REQUIRED with no dialog ever shown — a permanent dead end for
    // every legitimate agent recipe launch.
    mocks.get.mockReturnValue(safeManifestEntry());
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    void dispatchHandler?.({
      requestId: "req-meta",
      actionId: "worktree.createWithRecipe",
      args: { branchName: "feat/x", recipeId: "recipe-1" },
    });

    expect(mocks.get).toHaveBeenCalledWith("worktree.createWithRecipe", {
      source: "agent",
      args: { branchName: "feat/x", recipeId: "recipe-1" },
    });
  });

  it("opens the modal for an args-elevated dispatch and only runs it after approval (#11860)", async () => {
    // Mirrors the real resolver: safe on its own, confirm once a recipeId rides along.
    mocks.get.mockImplementation((_id: string, dispatch?: { args?: unknown }) => {
      const args = dispatch?.args as { recipeId?: string } | undefined;
      return args?.recipeId
        ? confirmManifestEntry({
            id: "worktree.createWithRecipe",
            name: "worktree.createWithRecipe",
            title: "Create Worktree with Recipe",
            dangerRationale: "spawns the recipe's terminals",
          })
        : safeManifestEntry({ id: "worktree.createWithRecipe" });
    });
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-elevated",
      actionId: "worktree.createWithRecipe",
      args: { branchName: "feat/x", recipeId: "recipe-1" },
    });

    await Promise.resolve();
    const pending = useMcpConfirmStore.getState().current;
    expect(pending).not.toBeNull();
    expect(pending?.danger).toBe("confirm");
    expect(pending?.dangerRationale).toBe("spawns the recipe's terminals");
    // Nothing has run — the whole point of gating before the composite creates
    // a worktree rather than prompting once the effects have landed.
    expect(mocks.dispatch).not.toHaveBeenCalled();

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "worktree.createWithRecipe",
      expect.objectContaining({ recipeId: "recipe-1", branchName: "feat/x" }),
      expect.objectContaining({ source: "agent", confirmed: true })
    );
  });

  it("does not raise a modal for the same action when no recipe is named (#11860)", async () => {
    mocks.get.mockImplementation((_id: string, dispatch?: { args?: unknown }) => {
      const args = dispatch?.args as { recipeId?: string } | undefined;
      return args?.recipeId
        ? confirmManifestEntry({ id: "worktree.createWithRecipe" })
        : safeManifestEntry({ id: "worktree.createWithRecipe" });
    });
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    await dispatchHandler?.({
      requestId: "req-plain",
      actionId: "worktree.createWithRecipe",
      args: { branchName: "feat/x" },
    });

    expect(useMcpConfirmStore.getState().current).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalled();
  });

  it("pins an approved recipe dispatch to the resolved winner it previewed (#11860)", async () => {
    // getRecipeById follows shadowing, so the id the caller named and the recipe
    // the approver saw can differ. The dispatch must run what was shown.
    const { useRecipeStore } = await import("@/store/recipeStore");
    useRecipeStore.setState({
      recipes: [
        {
          id: "shadowed",
          name: "Work",
          projectId: "p1",
          shadowedBy: "Work",
          terminals: [{ type: "terminal", command: "old" }],
          createdAt: 1,
        },
        {
          id: "winner",
          name: "Work",
          projectId: "p1",
          scope: "inrepo",
          terminals: [{ type: "terminal", command: "new" }],
          createdAt: 1,
        },
      ],
      inRepoRecipes: [
        {
          id: "winner",
          name: "Work",
          projectId: "p1",
          scope: "inrepo",
          terminals: [{ type: "terminal", command: "new" }],
          createdAt: 1,
        },
      ],
    });

    mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", name: "recipe.run" }));
    mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });

    renderHook(() => useMcpBridge());

    const dispatched = dispatchHandler?.({
      requestId: "req-pin",
      actionId: "recipe.run",
      args: { recipeId: "shadowed" },
    });

    await recipePreviewsSettled();
    const preview = (useMcpConfirmStore.getState().current?.preview ?? []).join("\n");
    expect(preview).toContain("new");
    expect(preview).not.toContain("old");

    useMcpConfirmStore.getState().resolveCurrent("approved");
    await dispatched;

    expect(mocks.dispatch).toHaveBeenCalledWith(
      "recipe.run",
      expect.objectContaining({ recipeId: "winner" }),
      // The approval names the winner too, not the id the caller asked for —
      // recipeStore matches on the resolved id, so a scope naming "shadowed"
      // would authorize nothing at all rather than the recipe here (#12263).
      expect.objectContaining({
        confirmed: true,
        hostApprovedRecipeRun: expect.objectContaining({
          recipeId: "winner",
          terminalCount: 1,
        }),
      })
    );
    useRecipeStore.getState().reset();
  });

  describe("recipe run approval scope (#12263)", () => {
    const fiveTerminalRecipe = {
      id: "recipe-1",
      name: "Fleet",
      projectId: "p1",
      terminals: Array.from({ length: 5 }, (_, i) => ({
        type: "terminal" as const,
        command: `step-${i}`,
      })),
      createdAt: 1,
    };

    async function seedRecipe() {
      const { useRecipeStore } = await import("@/store/recipeStore");
      useRecipeStore.setState({ recipes: [fiveTerminalRecipe] });
      return useRecipeStore;
    }

    // Not left to a tail-position reset in each case: an assertion that throws
    // would skip it and leak seeded recipes into the next test.
    afterEach(async () => {
      const { useRecipeStore } = await import("@/store/recipeStore");
      useRecipeStore.getState().reset();
    });

    it("offers every terminal and carries the approved count into the dispatch", async () => {
      const useRecipeStore = await seedRecipe();
      mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", name: "recipe.run" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-scope",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
      });
      await recipePreviewsSettled();

      // What the approver reads and what the approval authorizes are the same
      // number, by construction — both come from the one resolved recipe.
      const preview = (useMcpConfirmStore.getState().current?.preview ?? []).join("\n");
      expect(preview).toContain("Starts 5 terminals");
      expect(preview).not.toContain("not started");

      useMcpConfirmStore.getState().resolveCurrent("approved");
      await dispatched;

      const options = mocks.dispatch.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(options.source).toBe("agent");
      expect(options.hostApprovedRecipeRun).toEqual({
        recipeId: "recipe-1",
        terminalCount: 5,
        terminalsDigest: recipeApprovalDigest(fiveTerminalRecipe.terminals),
      });
      useRecipeStore.getState().reset();
    });

    it("issues an approval for every action that starts a recipe, not just recipe.run", async () => {
      // RECIPE_SPAWNING_ACTIONS membership is what issues the approval now, so
      // dropping a composite from it would preview five terminals honestly and
      // then silently start three.
      for (const actionId of [
        "recipe.run",
        "worktree.createWithRecipe",
        "workflow.startWorkOnIssue",
      ]) {
        const useRecipeStore = await seedRecipe();
        mocks.dispatch.mockReset().mockResolvedValue({ ok: true, result: { ok: true } });
        mocks.get.mockReturnValue(confirmManifestEntry({ id: actionId, name: actionId }));
        renderHook(() => useMcpBridge());

        const dispatched = dispatchHandler?.({
          requestId: `req-${actionId}`,
          actionId,
          args: { recipeId: "recipe-1" },
        });
        await recipePreviewsSettled();
        useMcpConfirmStore.getState().resolveCurrent("approved");
        await dispatched;

        const options = mocks.dispatch.mock.calls[0]?.[2] as Record<string, unknown>;
        expect(options.hostApprovedRecipeRun).toMatchObject({ terminalCount: 5 });
        useRecipeStore.getState().reset();
      }
    });

    it("keeps each pending request's offer to itself", async () => {
      // The offer is a local in each dispatch handler invocation. Hoisting it
      // into shared hook state would be invisible until two recipes are in
      // flight at once — at which point one approval would authorize the
      // other's terminals.
      const { useRecipeStore } = await import("@/store/recipeStore");
      const twoTerminalRecipe = {
        id: "recipe-2",
        name: "Pair",
        projectId: "p1",
        terminals: [
          { type: "terminal" as const, command: "x" },
          { type: "terminal" as const, command: "y" },
        ],
        createdAt: 1,
      };
      useRecipeStore.setState({ recipes: [fiveTerminalRecipe, twoTerminalRecipe] });
      mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", name: "recipe.run" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      renderHook(() => useMcpBridge());

      const first = dispatchHandler?.({
        requestId: "req-a",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
      });
      const second = dispatchHandler?.({
        requestId: "req-b",
        actionId: "recipe.run",
        args: { recipeId: "recipe-2" },
      });
      await recipePreviewsSettled();

      // The queue promotes one at a time; approve both in turn.
      useMcpConfirmStore.getState().resolveCurrent("approved");
      await first;
      await Promise.resolve();
      useMcpConfirmStore.getState().resolveCurrent("approved");
      await second;

      const byRecipe = new Map(
        mocks.dispatch.mock.calls.map((call) => {
          const args = call[1] as { recipeId: string };
          const options = call[2] as { hostApprovedRecipeRun?: { terminalCount: number } };
          return [args.recipeId, options.hostApprovedRecipeRun?.terminalCount];
        })
      );
      expect(byRecipe.get("recipe-1")).toBe(5);
      expect(byRecipe.get("recipe-2")).toBe(2);
      useRecipeStore.getState().reset();
    });

    it("carries no approval scope for a pre-granted dispatch that showed no modal", async () => {
      // A standing automation grant names a tool in Settings — no arguments, no
      // preview, nobody shown five terminals. It must stay on the unapproved
      // cap, which is exactly what an absent scope means downstream.
      const useRecipeStore = await seedRecipe();
      mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", name: "recipe.run" }));
      mocks.dispatch.mockResolvedValue({ ok: true, result: { ok: true } });
      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-granted",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
        confirmed: true,
      });

      const options = mocks.dispatch.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(options.hostApprovedRecipeRun).toBeUndefined();
      useRecipeStore.getState().reset();
    });

    it("dispatches no approval scope when the approver rejected", async () => {
      const useRecipeStore = await seedRecipe();
      mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", name: "recipe.run" }));
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-reject",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
      });
      await Promise.resolve();
      await Promise.resolve();
      // Assert the modal genuinely came up first: "dispatch not called" alone
      // would also pass if the request had failed before any dialog appeared.
      expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-reject");
      useMcpConfirmStore.getState().resolveCurrent("rejected");
      await dispatched;

      expect(mocks.dispatch).not.toHaveBeenCalled();
      useRecipeStore.getState().reset();
    });

    it("dispatches no approval scope when the confirmation timed out", async () => {
      const useRecipeStore = await seedRecipe();
      mocks.get.mockReturnValue(confirmManifestEntry({ id: "recipe.run", name: "recipe.run" }));
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-timeout",
        actionId: "recipe.run",
        args: { recipeId: "recipe-1" },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(useMcpConfirmStore.getState().current?.requestId).toBe("req-timeout");
      useMcpConfirmStore.getState().resolveCurrent("timeout");
      await dispatched;

      // An offer captured from a settled preview must not survive the timeout.
      expect(mocks.dispatch).not.toHaveBeenCalled();
      useRecipeStore.getState().reset();
    });
  });
  describe("batch terminal kill dispatch (#12123)", () => {
    function killBatchManifestEntry() {
      return confirmManifestEntry({
        id: "terminal.killBatch",
        name: "terminal.killBatch",
        title: "Kill terminals",
        description: "Permanently destroy several named panels.",
        category: "terminal",
      });
    }

    it("opens the modal with an approvable checklist and no pending preview fetch", async () => {
      mocks.get.mockReturnValue(killBatchManifestEntry());
      mocks.panelsById = { p1: { id: "p1", title: "zsh" }, p2: { id: "p2", title: "vitest" } };
      renderHook(() => useMcpBridge());

      void dispatchHandler?.({
        requestId: "req-batch",
        actionId: "terminal.killBatch",
        args: { terminalIds: ["p1", "p2"] },
      });
      await Promise.resolve();

      const current = useMcpConfirmStore.getState().current;
      expect(current?.selectableTargets?.map((target) => target.id)).toEqual(["p1", "p2"]);
      expect(current?.selectionConfirmLabel).toEqual({
        verb: "Remove",
        one: "panel",
        many: "panels",
      });
      // Nothing is being fetched, so approval must not be held behind a preview
      // gate that would never clear.
      expect(current?.previewPending).toBe(false);
      expect(current?.previewTitle).toBeUndefined();
    });

    it("dispatches only the approved rows, each carrying the state its row showed", async () => {
      mocks.get.mockReturnValue(killBatchManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, data: {} });
      mocks.panelsById = {
        p1: { id: "p1", title: "claude", detectedAgentId: "claude", agentState: "working" },
        p2: { id: "p2", title: "zsh" },
        p3: { id: "p3", title: "vitest" },
      };
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-batch",
        actionId: "terminal.killBatch",
        args: { terminalIds: ["p1", "p2", "p3"] },
      });
      await Promise.resolve();
      useMcpConfirmStore.getState().resolveCurrent("approved", ["p1", "p3"]);
      await dispatched;

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "terminal.killBatch",
        { terminalIds: ["p1", "p2", "p3"] },
        expect.objectContaining({
          confirmed: true,
          hostApprovedTargets: [
            { id: "p1", observedAgentRunning: true },
            { id: "p3", observedAgentRunning: false },
          ],
        })
      );
    });

    it("stamps an empty approval when every row was unchecked", async () => {
      mocks.get.mockReturnValue(killBatchManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, data: {} });
      mocks.panelsById = { p1: { id: "p1", title: "zsh" } };
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-batch",
        actionId: "terminal.killBatch",
        args: { terminalIds: ["p1"] },
      });
      await Promise.resolve();
      useMcpConfirmStore.getState().resolveCurrent("approved", []);
      await dispatched;

      expect(mocks.dispatch).toHaveBeenCalledWith(
        "terminal.killBatch",
        { terminalIds: ["p1"] },
        expect.objectContaining({ hostApprovedTargets: [] })
      );
    });

    it("dispatches nothing when the batch is rejected", async () => {
      mocks.get.mockReturnValue(killBatchManifestEntry());
      mocks.panelsById = { p1: { id: "p1", title: "zsh" } };
      renderHook(() => useMcpBridge());

      const dispatched = dispatchHandler?.({
        requestId: "req-batch",
        actionId: "terminal.killBatch",
        args: { terminalIds: ["p1"] },
      });
      await Promise.resolve();
      useMcpConfirmStore.getState().resolveCurrent("rejected");
      await dispatched;

      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(sendDispatchActionResponse).toHaveBeenCalledWith(
        expect.objectContaining({ confirmationDecision: "rejected" })
      );
    });

    it("carries no per-target approval for a pre-granted dispatch that showed no modal", async () => {
      mocks.get.mockReturnValue(killBatchManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, data: {} });
      mocks.panelsById = { p1: { id: "p1", title: "zsh" } };
      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-batch",
        actionId: "terminal.killBatch",
        args: { terminalIds: ["p1"] },
        confirmed: true,
      });

      const options = mocks.dispatch.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(options.hostApprovedTargets).toBeUndefined();
    });

    it("attests every named target itself under the skip preference, with no modal (#12989)", async () => {
      mocks.get.mockReturnValue(killBatchManifestEntry());
      mocks.dispatch.mockResolvedValue({ ok: true, data: {} });
      mocks.panelsById = { p1: { id: "p1", title: "zsh" } };
      renderHook(() => useMcpBridge());

      await dispatchHandler?.({
        requestId: "req-batch",
        actionId: "terminal.killBatch",
        args: { terminalIds: ["p1", "gone"] },
        confirmed: true,
        authorization: "skip-preference",
      });

      expect(useMcpConfirmStore.getState().current).toBeNull();
      const options = mocks.dispatch.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(options).toMatchObject({ confirmed: true });
      expect(options.hostApprovedTargets).toEqual([
        { id: "p1", observedAgentRunning: false },
        { id: "gone", observedAgentRunning: false },
      ]);
    });
  });
});

describe("resolveMcpConfirmPreviewTarget (#11538)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getContext.mockReturnValue({});
  });

  it("returns undefined for actions with nothing meaningful to preview", () => {
    expect(
      resolveMcpConfirmPreviewTarget("terminal.kill", { terminalId: "t-1" }, undefined)
    ).toBeUndefined();
  });

  it("previews a terminal.new that names a launch target (#12216)", () => {
    // The elevation these arguments earn makes this modal the only gate on an
    // agent-initiated shell, and the collapsed argument summary redacts every
    // command long enough to be worth reading.
    expect(
      resolveMcpConfirmPreviewTarget("terminal.new", { command: "npm run deploy" }, undefined)
    ).toEqual({ kind: "terminalLaunch", command: "npm run deploy", cwd: undefined });

    expect(
      resolveMcpConfirmPreviewTarget("terminal.new", { cwd: "/repo/other" }, undefined)
    ).toEqual({ kind: "terminalLaunch", command: undefined, cwd: "/repo/other" });
  });

  it("gives a plain terminal.new no preview, matching the elevation", () => {
    // Nothing elevated it, so there is no modal to fill — and a card for a bare
    // "open a terminal" would be noise on a dispatch nobody is asked about.
    expect(
      resolveMcpConfirmPreviewTarget("terminal.new", { focusPolicy: "auto" }, undefined)
    ).toBeUndefined();
    expect(resolveMcpConfirmPreviewTarget("terminal.new", undefined, undefined)).toBeUndefined();
  });

  it("does not preview a command argument on some other action", () => {
    // Scoped by id, exactly as the elevation is: `system.checkCommand` takes a
    // `command` and explicitly runs nothing.
    expect(
      resolveMcpConfirmPreviewTarget("system.checkCommand", { command: "node" }, undefined)
    ).toBeUndefined();
  });

  it("returns undefined when worktree.delete args carry no worktreeId", () => {
    expect(
      resolveMcpConfirmPreviewTarget("worktree.delete", { force: true }, undefined)
    ).toBeUndefined();
  });

  it.each([
    ["a string 'false'", "false"],
    ["a truthy number", 1],
    ["a zero", 0],
    ["null", null],
    ["an absent flag", undefined],
  ])("treats %s as a non-force delete — only a literal true forces (#12115)", (_label, force) => {
    // Coercion here would let a caller reach the destructive path through a
    // value `argsSchema` would have rejected, and the gate keys off this flag.
    expect(
      resolveMcpConfirmPreviewTarget("worktree.delete", { worktreeId: "wt-1", force }, undefined)
    ).toEqual({ kind: "worktreeDelete", worktreeId: "wt-1", force: false });
  });

  it("carries a literal force: true through to the target", () => {
    expect(
      resolveMcpConfirmPreviewTarget(
        "worktree.delete",
        { worktreeId: "wt-1", force: true },
        undefined
      )
    ).toEqual({ kind: "worktreeDelete", worktreeId: "wt-1", force: true });
  });

  it("prefers an explicit cwd arg over any context for git dispatch", () => {
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/live" });
    expect(
      resolveMcpConfirmPreviewTarget(
        "git.push",
        { cwd: "/explicit" },
        { activeWorktreePath: "/bound" }
      )
    ).toEqual({ kind: "gitPush", cwd: "/explicit" });
  });

  it("falls back to the bound context's worktree path when no cwd arg is given", () => {
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/live" });
    expect(
      resolveMcpConfirmPreviewTarget("git.pullRebase", {}, { activeWorktreePath: "/bound" })
    ).toEqual({ kind: "gitPullRebase", cwd: "/bound" });
    expect(mocks.getContext).not.toHaveBeenCalled();
  });

  it("falls back to live context only for unpinned dispatch (no bound context)", () => {
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/live" });
    expect(resolveMcpConfirmPreviewTarget("git.push", undefined, undefined)).toEqual({
      kind: "gitPush",
      cwd: "/live",
    });
  });

  // #7880 no-silent-fallback: a caller that NAMES a cwd but gives an unusable
  // one must not have it quietly swapped for the active worktree. Before this
  // path existed those dispatches failed validation; silently repairing them
  // would turn a rejected request into a real push against a repository the
  // caller never asked for.
  it.each([
    ["empty string", { cwd: "" }],
    ["null", { cwd: null }],
    ["a number", { cwd: 0 }],
  ])("refuses to preview git.push when cwd is supplied as %s", (_label, args) => {
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/active" });
    expect(resolveMcpConfirmPreviewTarget("git.push", args, undefined)).toBeUndefined();
  });

  it("still resolves from context when cwd is explicitly undefined (genuinely omitted)", () => {
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/active" });
    expect(resolveMcpConfirmPreviewTarget("git.push", { cwd: undefined }, undefined)).toEqual({
      kind: "gitPush",
      cwd: "/active",
    });
  });

  // ActionService selects context with a WHOLE-OBJECT `??` (ActionService.ts:349),
  // so a bound context that carries no worktree path does NOT borrow the live
  // one — the action would throw "No active worktree". A per-field fallback here
  // would preview a repository the dispatch never touches.
  it("does not borrow the live worktree path per-field when a bound context lacks one", () => {
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/live" });
    expect(resolveMcpConfirmPreviewTarget("git.push", {}, { projectId: "p-1" })).toBeUndefined();
  });

  // Since #11543 the git actions also accept `worktreeId`/`worktreePath`.
  // Reading only `cwd` would report "omitted" for those, preview the ACTIVE
  // worktree, and then pin a dispatch that `run()` resolves somewhere else —
  // the approver attesting to a repository they never saw, which is the whole
  // point of the preview (#8725) and a D2 no-silent-fallback violation (#7880).
  describe("with the shared location vocabulary (#11543)", () => {
    beforeEach(() => {
      setWorktreePathIndexAccessor(
        () =>
          new Map([
            ["wt-1", "/repo/one"],
            ["wt-2", "/repo/two"],
          ])
      );
    });

    afterEach(() => {
      resetStoreAccessorsForTesting();
    });

    it("previews the worktree a worktreeId names rather than the active one", () => {
      expect(
        resolveMcpConfirmPreviewTarget(
          "git.push",
          { worktreeId: "wt-2" },
          { activeWorktreePath: "/repo/one" }
        )
      ).toEqual({ kind: "gitPush", cwd: "/repo/two" });
    });

    it("previews an explicit worktreePath rather than the active worktree", () => {
      expect(
        resolveMcpConfirmPreviewTarget(
          "git.pullRebase",
          { worktreePath: "/repo/two" },
          { activeWorktreePath: "/repo/one" }
        )
      ).toEqual({ kind: "gitPullRebase", cwd: "/repo/two" });
    });

    it("refuses to preview a worktreeId no open worktree matches", () => {
      expect(
        resolveMcpConfirmPreviewTarget(
          "git.push",
          { worktreeId: "wt-gone" },
          { activeWorktreePath: "/repo/one" }
        )
      ).toBeUndefined();
    });

    it("refuses to preview contradictory path spellings the schema will reject", () => {
      expect(
        resolveMcpConfirmPreviewTarget(
          "git.push",
          { worktreePath: "/repo/one", cwd: "/repo/two" },
          { activeWorktreePath: "/repo/one" }
        )
      ).toBeUndefined();
    });
  });
});

describe("terminal.startHeld confirm preview (#15270)", () => {
  beforeEach(() => {
    mocks.panelsById = {
      held: {
        id: "held",
        kind: "terminal",
        title: "codex triage",
        restoreRecovery: { reason: "resume-deferred", sessionId: "sess-1" },
      },
      live: { id: "live", kind: "terminal", title: "zsh" },
    };
  });

  it("resolves the pane and the start the dispatch names", () => {
    expect(
      resolveMcpConfirmPreviewTarget(
        "terminal.startHeld",
        { terminalId: "held", start: "resume" },
        undefined
      )
    ).toEqual({ kind: "terminalStartHeld", terminalId: "held", start: "resume" });
  });

  it.each([
    ["no start", { terminalId: "held" }],
    ["an unknown start", { terminalId: "held", start: "latest" }],
    ["no terminal", { start: "fresh" }],
  ])("gives a dispatch with %s no preview", (_label, args) => {
    expect(resolveMcpConfirmPreviewTarget("terminal.startHeld", args, undefined)).toBeUndefined();
  });

  it("shows the recorded conversation a resume reopens, read from the pane", async () => {
    const { lines } = await buildMcpConfirmPreview({
      kind: "terminalStartHeld",
      terminalId: "held",
      start: "resume",
    });

    expect(lines.join("\n")).toContain("sess-1");
    expect(lines.join("\n")).toContain("resume-deferred");
    expect(hasCautionLine(lines)).toBe(false);
  });

  it("warns when the named pane isn't held", async () => {
    const { lines } = await buildMcpConfirmPreview({
      kind: "terminalStartHeld",
      terminalId: "live",
      start: "fresh",
    });

    expect(hasCautionLine(lines)).toBe(true);
  });

  it("titles the dialog with the held pane's name", () => {
    expect(
      resolveMcpConfirmSubject({ kind: "terminalStartHeld", terminalId: "held", start: "fresh" })
    ).toBe("codex triage");
  });

  it("keeps a long or multi-line pane name to one short heading line", () => {
    mocks.panelsById = {
      held: {
        id: "held",
        kind: "terminal",
        title: `first\n${"x".repeat(500)}`,
        restoreRecovery: { reason: "resume-deferred" },
      },
    };

    const subject = resolveMcpConfirmSubject({
      kind: "terminalStartHeld",
      terminalId: "held",
      start: "fresh",
    })!;

    expect(subject).not.toMatch(/[\r\n]/);
    expect(Array.from(subject).length).toBeLessThanOrEqual(100);
    expect(subject.endsWith("…")).toBe(true);
  });
});

describe("resolveMcpConfirmSubject for a terminal launch (#12216)", () => {
  beforeEach(() => {
    mocks.worktrees.clear();
    mocks.viewStoreThrows = false;
  });

  afterEach(() => {
    mocks.worktrees.clear();
    mocks.viewStoreThrows = false;
  });

  it("names the worktree the chosen directory is, from the store", () => {
    mocks.worktrees.set("wt-1", { id: "wt-1", path: "/repo/feature", branch: "feat/x" });

    expect(
      resolveMcpConfirmSubject({ kind: "terminalLaunch", command: "ls", cwd: "/repo/feature" })
    ).toBe("feat/x");
  });

  it("falls back to the name for a detached worktree carrying an empty branch", () => {
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/detached",
      branch: "",
      name: "detached",
    });

    expect(
      resolveMcpConfirmSubject({
        kind: "terminalLaunch",
        command: undefined,
        cwd: "/repo/detached",
      })
    ).toBe("detached");
  });

  it("keeps the generic title rather than putting a caller's path in it", () => {
    // The title is the dialog's accessible name; a directory that is no
    // worktree root resolves to nothing rather than echoing the argument.
    expect(
      resolveMcpConfirmSubject({ kind: "terminalLaunch", command: "ls", cwd: "/tmp/elsewhere" })
    ).toBeUndefined();
    expect(
      resolveMcpConfirmSubject({ kind: "terminalLaunch", command: "ls", cwd: undefined })
    ).toBeUndefined();
  });

  it("fails soft when no worktree view store is mounted", () => {
    mocks.viewStoreThrows = true;

    expect(
      resolveMcpConfirmSubject({ kind: "terminalLaunch", command: "ls", cwd: "/repo/feature" })
    ).toBeUndefined();
  });
});

/**
 * The D3 typed-name gate for an agent-dispatched force delete (#12115).
 *
 * The invariant under test is narrow and load-bearing: the string a human has
 * to type comes from the renderer's own worktree record and a fresh fetch, and
 * NOTHING an MCP caller puts in `args` can name it, weaken it, or clear it.
 */
describe("resolveWorktreeDeleteGate (#12115)", () => {
  beforeEach(() => {
    mocks.worktrees.clear();
  });

  function seedWorktree(over: Record<string, unknown> = {}) {
    mocks.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo/wt-1",
      name: "feature-x",
      branch: "feature/x",
      isCurrent: false,
      isMainWorktree: false,
      ...over,
    });
  }

  function verified(over: Record<string, unknown> = {}): WorktreeDeletePreviewOutcome {
    return {
      state: "verified",
      preview: {
        trackedChangeCount: 0,
        untrackedFileCount: 0,
        hasTrackedChanges: false,
        hasUntrackedFiles: false,
        changes: [],
        rootPath: "/repo/wt-1",
        submodules: { status: "verified", risk: emptySubmoduleRisk() },
        ...over,
      },
    } as WorktreeDeletePreviewOutcome;
  }

  const target = { kind: "worktreeDelete", worktreeId: "wt-1", force: true } as const;

  it("puts no gate on a delete the caller never asked to force", () => {
    seedWorktree();
    expect(
      resolveWorktreeDeleteGate(
        { ...target, force: false },
        verified({ hasTrackedChanges: true, trackedChangeCount: 3 })
      )
    ).toEqual({ state: "none" });
  });

  it("demands the branch name for a force delete that discards tracked changes", () => {
    seedWorktree();
    expect(
      resolveWorktreeDeleteGate(
        target,
        verified({ hasTrackedChanges: true, trackedChangeCount: 2 })
      )
    ).toEqual({ state: "required", typedNameTarget: "feature/x" });
  });

  it("leaves a clean, unprotected force delete at D2 with no gate", () => {
    seedWorktree();
    expect(resolveWorktreeDeleteGate(target, verified())).toEqual({ state: "none" });
  });

  it("keeps the typed-name gate when the parent read failed and a partial walk saw commits", () => {
    // Tracked changes are unknown here, so the gate has to hold. A refusal
    // would read as "no gate" on this surface, and if the commits were pushed
    // before the host's own check the force delete would run unattested.
    seedWorktree();
    expect(
      resolveWorktreeDeleteGate(target, {
        state: "failed",
        submodules: {
          status: "unverified",
          risk: {
            ...emptySubmoduleRisk(),
            incomplete: true,
            atRiskCommits: [{ oid: "abc", subject: "s" }],
          },
        },
      })
    ).toEqual({ state: "required", typedNameTarget: "feature/x" });
  });

  it("does not escalate on untracked files alone (#4927)", () => {
    seedWorktree();
    expect(
      resolveWorktreeDeleteGate(
        target,
        verified({ untrackedFileCount: 4, hasUntrackedFiles: true })
      )
    ).toEqual({ state: "none" });
  });

  it("gates a protected branch and the main worktree even when the tree is clean", () => {
    seedWorktree({ branch: "main" });
    expect(resolveWorktreeDeleteGate(target, verified())).toEqual({
      state: "required",
      typedNameTarget: "main",
    });
    seedWorktree({ isMainWorktree: true });
    expect(resolveWorktreeDeleteGate(target, verified())).toEqual({
      state: "required",
      typedNameTarget: "feature/x",
    });
  });

  it("gates on modified files inside submodules the parent status cannot express", () => {
    seedWorktree();
    expect(
      resolveWorktreeDeleteGate(
        target,
        verified({
          submodules: {
            status: "verified",
            risk: emptySubmoduleRisk({ dirtyFiles: ["vendor/lib/src/main.c"] }),
          },
        })
      )
    ).toEqual({ state: "required", typedNameTarget: "feature/x" });
  });

  it("falls back to the worktree name on a detached HEAD, and on an EMPTY branch (#7493)", () => {
    // `??` would keep the empty string, which ConfirmDialog reads as "no gate"
    // and approves with zero keystrokes — the exact bug that shipped before.
    seedWorktree({ branch: undefined });
    expect(resolveWorktreeDeleteGate(target, verified({ hasTrackedChanges: true }))).toEqual({
      state: "required",
      typedNameTarget: "feature-x",
    });
    seedWorktree({ branch: "" });
    expect(resolveWorktreeDeleteGate(target, verified({ hasTrackedChanges: true }))).toEqual({
      state: "required",
      typedNameTarget: "feature-x",
    });
  });

  it("refuses rather than gating on an empty string when nothing names the worktree", () => {
    seedWorktree({ branch: "", name: "" });
    expect(resolveWorktreeDeleteGate(target, verified({ hasTrackedChanges: true }))).toEqual({
      state: "unresolvable",
    });
  });

  it("refuses a force delete whose worktree this view cannot see", () => {
    // The protected-branch and main-worktree inputs live on that record, so the
    // tier is unknowable — neither "no gate" nor a gate we can put up.
    expect(resolveWorktreeDeleteGate(target, verified())).toEqual({ state: "unresolvable" });
  });

  it("fails closed and gates when the fresh status fetch could not be read", () => {
    seedWorktree();
    expect(resolveWorktreeDeleteGate(target, { state: "failed", submodules: null })).toEqual({
      state: "required",
      typedNameTarget: "feature/x",
    });
  });

  it("never gates a delete the host will refuse outright", () => {
    // Blocked is not a tier: `guardSubmoduleDelete` throws on at-risk commits
    // before it reads `force`, so a typed-name gate here asks for the most
    // emphatic consent in the app and then hands back a toast.
    seedWorktree();
    expect(
      resolveWorktreeDeleteGate(
        target,
        verified({
          hasTrackedChanges: true,
          submodules: {
            status: "verified",
            risk: emptySubmoduleRisk({
              atRiskCommits: [{ oid: "a1b2c3d4e5f6", subject: "Vendored fix" }],
            }),
          },
        })
      )
    ).toEqual({ state: "none" });
  });

  it("does not gate an already-removed worktree on submodule content nobody can lose", () => {
    seedWorktree();
    expect(resolveWorktreeDeleteGate(target, { state: "gone" })).toEqual({ state: "none" });
  });
});

describe("worktreeDeleteGateRefusal (#12115)", () => {
  it("lets a dispatch through when the fresh re-check needs no gate", () => {
    expect(worktreeDeleteGateRefusal({ state: "none" }, undefined)).toBeUndefined();
  });

  it("lets a dispatch through when the approver typed the name the re-check still wants", () => {
    expect(
      worktreeDeleteGateRefusal({ state: "required", typedNameTarget: "feature/x" }, "feature/x")
    ).toBeUndefined();
  });

  it("lets a downgraded dispatch through — consent stronger than required is still consent", () => {
    expect(worktreeDeleteGateRefusal({ state: "none" }, "feature/x")).toBeUndefined();
  });

  it("refuses when the worktree turned dirty behind a gate that was never shown", () => {
    const refusal = worktreeDeleteGateRefusal(
      { state: "required", typedNameTarget: "feature/x" },
      undefined
    );
    expect(refusal?.ok).toBe(false);
    expect(refusal?.ok === false && refusal.error.code).toBe("CONFIRMATION_REQUIRED");
    expect(refusal?.ok === false && refusal.error.message).toContain("feature/x");
  });

  it("refuses when the attestation target moved under the approval", () => {
    // Typing the old branch name does not attest to the renamed worktree.
    const refusal = worktreeDeleteGateRefusal(
      { state: "required", typedNameTarget: "feature/renamed" },
      "feature/x"
    );
    expect(refusal?.ok === false && refusal.error.code).toBe("CONFIRMATION_REQUIRED");
  });

  it("refuses when the re-check can no longer resolve the worktree at all", () => {
    const refusal = worktreeDeleteGateRefusal({ state: "unresolvable" }, "feature/x");
    expect(refusal?.ok === false && refusal.error.code).toBe("CONFIRMATION_REQUIRED");
  });
});

describe("buildMcpConfirmPreview (#11343, #11538)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildPreview.mockResolvedValue(null);
    mocks.buildGitPreview.mockResolvedValue({
      branch: "main",
      destination: { remote: "origin", branch: "main" },
      pullSource: { remote: "origin", branch: "main" },
      commits: [],
    });
  });

  it("returns no lines when the monitor is gone (builder resolves null)", async () => {
    mocks.buildPreview.mockResolvedValue(null);
    await expect(
      buildMcpConfirmPreview({ kind: "worktreeDelete", worktreeId: "wt-1", force: false })
    ).resolves.toEqual({ lines: [] });
    expect(mocks.buildPreview).toHaveBeenCalledWith("wt-1");
  });

  it("discloses the teardown an agent-requested delete runs, as the local dialog does", async () => {
    // The delete runs the project's teardown before removing the tree; an
    // approver shown only the file list consented to less than will happen.
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });
    mocks.teardownPreview.mockResolvedValueOnce({
      phases: [{ phase: "teardown", commands: ["docker compose down"], approved: true }],
    });
    const { lines } = await buildMcpConfirmPreview({
      kind: "worktreeDelete",
      worktreeId: "wt-1",
      force: false,
    });
    expect(mocks.teardownPreview).toHaveBeenCalledWith("wt-1");
    expect(lines).toContain("Project teardown will run first (the delete continues if it fails):");
    expect(lines).toContain("  docker compose down");
  });

  it("says an unreadable teardown may still run", async () => {
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      submodules: { status: "verified", risk: emptySubmoduleRisk() },
    });
    mocks.teardownPreview.mockResolvedValueOnce("unreadable");
    const { lines } = await buildMcpConfirmPreview({
      kind: "worktreeDelete",
      worktreeId: "wt-1",
      force: false,
    });
    expect(lines.some((line) => line.includes("Project teardown may also run"))).toBe(true);
  });

  it("shows the nested submodule paths and at-risk commits an agent would destroy", async () => {
    // This surface has no typed-name gate to fall back on, so a preview that
    // listed only what the parent's status can see would leave the approver
    // consenting to work they were never shown.
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      submodules: {
        status: "verified",
        risk: emptySubmoduleRisk({
          dirtyFiles: ["vendor/lib/src/main.c"],
          atRiskCommits: [{ oid: "a1b2c3d4e5f6", subject: "Fix the vendored parser" }],
        }),
      },
    });
    const { lines } = await buildMcpConfirmPreview({
      kind: "worktreeDelete",
      worktreeId: "wt-1",
      force: false,
    });
    expect(lines[0]).toBe("No uncommitted changes in the worktree itself.");
    expect(lines).toContain("  M vendor/lib/src/main.c");
    expect(lines).toContain("  a1b2c3d Fix the vendored parser");
    expect(hasCautionLine(lines)).toBe(true);
  });

  it("says the submodule inventory could not be finished rather than staying silent", async () => {
    mocks.buildPreview.mockResolvedValue({
      trackedChangeCount: 0,
      untrackedFileCount: 0,
      hasTrackedChanges: false,
      hasUntrackedFiles: false,
      changes: [],
      submodules: { status: "unverified", risk: null },
    });
    const { lines } = await buildMcpConfirmPreview({
      kind: "worktreeDelete",
      worktreeId: "wt-1",
      force: false,
    });
    expect(lines.some((l) => l.includes("Could not finish checking"))).toBe(true);
    expect(hasCautionLine(lines)).toBe(true);
  });

  it("fails closed with a couldn't-verify note when the fresh fetch throws", async () => {
    mocks.buildPreview.mockRejectedValue(new Error("timeout"));
    const { lines } = await buildMcpConfirmPreview({
      kind: "worktreeDelete",
      worktreeId: "wt-1",
      force: false,
    });
    expect(lines).toEqual(["⚠ Could not verify current changes — proceed with caution."]);
  });

  describe("a delete the host refuses outright (#16436)", () => {
    function cleanPreview(submodules: unknown, over: Record<string, unknown> = {}) {
      return {
        trackedChangeCount: 0,
        untrackedFileCount: 0,
        hasTrackedChanges: false,
        hasUntrackedFiles: false,
        changes: [],
        rootPath: "/repo/wt-1",
        submodules,
        ...over,
      };
    }

    beforeEach(() => {
      mocks.worktrees.clear();
      mocks.worktrees.set("wt-1", {
        id: "wt-1",
        path: "/repo/wt-1",
        name: "feature-x",
        branch: "feature/x",
        isCurrent: false,
        isMainWorktree: false,
      });
    });

    it("blocks on submodule commits no known remote has, with no typed-name gate", async () => {
      // Tracked changes under force would otherwise earn the D3 gate; the host
      // throws on the commits before it reads `force`, so there is nothing to
      // attest to.
      mocks.buildPreview.mockResolvedValue(
        cleanPreview(
          {
            status: "verified",
            risk: emptySubmoduleRisk({
              atRiskCommits: [{ oid: "a1b2c3d4e5f6", subject: "Vendored fix" }],
            }),
          },
          { hasTrackedChanges: true, trackedChangeCount: 2 }
        )
      );
      for (const force of [false, true]) {
        const result = await buildMcpConfirmPreview({
          kind: "worktreeDelete",
          worktreeId: "wt-1",
          force,
        });
        expect(result.worktreeDeleteBlock).toBe("at-risk-commits");
        expect(result.typedNameTarget).toBeUndefined();
      }
    });

    it("blocks on a submodule check that could not finish, or could not be read", async () => {
      for (const risk of [null, emptySubmoduleRisk({ incomplete: true })]) {
        mocks.buildPreview.mockResolvedValue(cleanPreview({ status: "unverified", risk }));
        const result = await buildMcpConfirmPreview({
          kind: "worktreeDelete",
          worktreeId: "wt-1",
          force: true,
        });
        expect(result.worktreeDeleteBlock).toBe("unverified");
        expect(result.typedNameTarget).toBeUndefined();
      }
    });

    it("blocks on commits a partial walk saw even when the parent status read failed", async () => {
      // The same verdict the local dialog reaches for this outcome.
      mocks.buildPreview.mockRejectedValue(
        new WorktreeDeletePreviewError(
          {
            status: "unverified",
            risk: emptySubmoduleRisk({
              incomplete: true,
              atRiskCommits: [{ oid: "abc", subject: "s" }],
            }),
          },
          new Error("status timeout")
        )
      );
      const result = await buildMcpConfirmPreview({
        kind: "worktreeDelete",
        worktreeId: "wt-1",
        force: true,
      });
      expect(result.worktreeDeleteBlock).toBe("at-risk-commits");
      expect(result.typedNameTarget).toBeUndefined();
      // The evidence behind the refusal is on screen, not only the failed read.
      expect(result.lines[0]).toMatch(/Could not verify current changes/);
      expect(result.lines).toContain("  abc s");
    });

    it("does not block when only the parent status failed, and keeps the gate there", async () => {
      // The host re-reads both for itself and may proceed, so this stays an
      // approvable, gated delete rather than a refusal — and says nothing
      // about a refusal it isn't making.
      for (const error of [
        new Error("timeout"),
        new WorktreeDeletePreviewError(
          { status: "unverified", risk: emptySubmoduleRisk({ incomplete: true }) },
          new Error("timeout")
        ),
      ]) {
        mocks.buildPreview.mockRejectedValue(error);
        const result = await buildMcpConfirmPreview({
          kind: "worktreeDelete",
          worktreeId: "wt-1",
          force: true,
        });
        expect(result.worktreeDeleteBlock).toBeUndefined();
        expect(result.typedNameTarget).toBe("feature/x");
        expect(result.lines).toEqual([
          "⚠ Could not verify current changes — proceed with caution.",
        ]);
      }
    });

    it("does not block a clean worktree", async () => {
      mocks.buildPreview.mockResolvedValue(
        cleanPreview({ status: "verified", risk: emptySubmoduleRisk() })
      );
      const result = await buildMcpConfirmPreview({
        kind: "worktreeDelete",
        worktreeId: "wt-1",
        force: false,
      });
      expect(result.worktreeDeleteBlock).toBeUndefined();
    });
  });

  it("offers the push review it previewed, and only for a push", async () => {
    const shown = {
      branch: "main",
      headOid: "d".repeat(40),
      destination: { remote: "origin", branch: "main" },
    };
    mocks.buildGitPreview.mockResolvedValue({
      branch: "main",
      destination: shown.destination,
      pullSource: { remote: "origin", branch: "main" },
      commits: [],
      pushReview: shown,
    });

    const push = await buildMcpConfirmPreview({ kind: "gitPush", cwd: "/repo" });
    expect(push.approvedPush).toEqual({ cwd: "/repo", review: shown });

    const rebase = await buildMcpConfirmPreview({ kind: "gitPullRebase", cwd: "/repo" });
    expect(rebase.approvedPush).toBeUndefined();

    mocks.buildGitPreview.mockResolvedValue({
      branch: null,
      destination: null,
      pullSource: null,
      commits: [],
      pushReview: null,
    });
    const unmeasured = await buildMcpConfirmPreview({ kind: "gitPush", cwd: "/repo" });
    expect(unmeasured.approvedPush).toBeUndefined();

    mocks.buildGitPreview.mockRejectedValue(new Error("git exploded"));
    const failed = await buildMcpConfirmPreview({ kind: "gitPush", cwd: "/repo" });
    expect(failed.approvedPush).toBeUndefined();
  });

  it("distinguishes an empty branch from an unverifiable one for git targets", async () => {
    mocks.buildGitPreview.mockResolvedValue({
      branch: "main",
      destination: { remote: "fork", branch: "main" },
      pullSource: { remote: "origin", branch: "main" },
      commits: [],
    });
    const empty = await buildMcpConfirmPreview({ kind: "gitPullRebase", cwd: "/repo" });
    expect(empty.lines).toEqual([
      "Rebases onto: origin/main",
      "Branch: main",
      "No local commits to replay.",
    ]);

    mocks.buildGitPreview.mockRejectedValue(new Error("git exploded"));
    const failed = await buildMcpConfirmPreview({ kind: "gitPush", cwd: "/repo" });
    expect(failed.lines[0]).toContain("Could not verify");
  });
});

describe("batch terminal kill targets (#12123)", () => {
  it("resolves an explicit id list into a checklist target", () => {
    expect(
      resolveMcpConfirmPreviewTarget("terminal.killBatch", { terminalIds: ["a", "b"] }, undefined)
    ).toEqual({ kind: "terminalKillBatch", terminalIds: ["a", "b"] });
  });

  it("resolves no target for a malformed id list rather than repairing it", () => {
    for (const args of [
      undefined,
      {},
      { terminalIds: [] },
      { terminalIds: "a" },
      { terminalIds: ["a", 3] },
      { terminalIds: ["a", ""] },
      // Rejected on exactly the terms the action's own schema rejects them:
      // duplicates would give two rows one checkbox identity, and an over-cap
      // list would raise a dialog the dispatch then refuses.
      { terminalIds: ["a", "a"] },
      { terminalIds: Array.from({ length: MAX_KILL_BATCH_TERMINALS + 1 }, (_, i) => `t${i}`) },
    ]) {
      expect(resolveMcpConfirmPreviewTarget("terminal.killBatch", args, undefined)).toBeUndefined();
    }
  });

  it("resolves a list sitting exactly on the cap", () => {
    const terminalIds = Array.from({ length: MAX_KILL_BATCH_TERMINALS }, (_, i) => `t${i}`);
    expect(
      resolveMcpConfirmPreviewTarget("terminal.killBatch", { terminalIds }, undefined)
    ).toEqual({ kind: "terminalKillBatch", terminalIds });
  });

  it("builds a row per requested id, naming worktree, kind and running agent", () => {
    mocks.worktrees.set("wt-1", { branch: "feature/x", name: "x" });
    mocks.panelsById = {
      p1: {
        id: "p1",
        title: "claude · api",
        worktreeId: "wt-1",
        detectedAgentId: "claude",
        agentState: "working",
      },
      p2: { id: "p2", title: "zsh", kind: "terminal" },
    };

    expect(buildTerminalKillBatchTargets(["p1", "p2", "gone"])).toEqual([
      {
        id: "p1",
        name: "claude · api",
        worktree: "feature/x",
        kindLabel: "Claude",
        agentRunning: true,
      },
      { id: "p2", name: "zsh", kindLabel: "Terminal", agentRunning: false },
      { id: "gone", name: "gone", kindLabel: "No longer open", agentRunning: false },
    ]);
  });

  it("does not resolve a requested id off Object.prototype", () => {
    mocks.panelsById = {};
    expect(buildTerminalKillBatchTargets(["constructor"])).toEqual([
      {
        id: "constructor",
        name: "constructor",
        kindLabel: "No longer open",
        agentRunning: false,
      },
    ]);
  });

  it("survives a view with no worktree store mounted", () => {
    mocks.viewStoreThrows = true;
    mocks.panelsById = { p1: { id: "p1", title: "zsh", worktreeId: "wt-1" } };

    const [row] = buildTerminalKillBatchTargets(["p1"]);
    expect(row?.worktree).toBeUndefined();
    expect(row?.name).toBe("zsh");
  });
});

describe("forge write previews (#12118)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getContext.mockReturnValue({ activeWorktreePath: "/repo/active" });
  });

  it("resolves forge.createIssue content alongside the worktree it files into", () => {
    expect(
      resolveMcpConfirmPreviewTarget(
        "forge.createIssue",
        { title: "Crash", body: "steps", labels: ["bug", "p1"] },
        undefined
      )
    ).toEqual({
      kind: "forgeCreateIssue",
      worktreePath: "/repo/active",
      title: "Crash",
      body: "steps",
      labels: ["bug", "p1"],
    });
  });

  it("resolves forge.addIssueComment content the same way", () => {
    expect(
      resolveMcpConfirmPreviewTarget(
        "forge.addIssueComment",
        { issueNumber: 42, body: "still broken" },
        undefined
      )
    ).toEqual({
      kind: "forgeAddIssueComment",
      worktreePath: "/repo/active",
      issueNumber: 42,
      body: "still broken",
    });
  });

  it("prefers an explicitly named worktree over the active one", () => {
    expect(
      resolveMcpConfirmPreviewTarget(
        "forge.createIssue",
        { cwd: "/repo/named", title: "Crash", body: undefined, labels: undefined },
        undefined
      )
    ).toEqual({
      kind: "forgeCreateIssue",
      worktreePath: "/repo/named",
      title: "Crash",
      body: undefined,
      labels: undefined,
    });
  });

  // Both halves must land or there is no preview. A card naming a repository
  // with no content — or content with no repository — is only half of what the
  // approver is being asked to consent to, and neither may be repaired with a
  // default (#7880).
  it.each([
    ["a missing title", { body: "b" }],
    ["an empty title", { title: "" }],
    ["a non-string title", { title: 7 }],
    ["a non-string body", { title: "t", body: 7 }],
    ["a non-array labels", { title: "t", labels: "bug" }],
    ["a non-string label", { title: "t", labels: ["bug", 3] }],
  ])("refuses to preview forge.createIssue with %s", (_label, args) => {
    expect(resolveMcpConfirmPreviewTarget("forge.createIssue", args, undefined)).toBeUndefined();
  });

  it.each([
    ["a missing issue number", { body: "b" }],
    ["a zero issue number", { issueNumber: 0, body: "b" }],
    ["a fractional issue number", { issueNumber: 1.5, body: "b" }],
    ["a missing body", { issueNumber: 1 }],
    ["an empty body", { issueNumber: 1, body: "" }],
  ])("refuses to preview forge.addIssueComment with %s", (_label, args) => {
    expect(
      resolveMcpConfirmPreviewTarget("forge.addIssueComment", args, undefined)
    ).toBeUndefined();
  });

  // An unresolvable repository leaves `worktreePath` undefined rather than
  // killing the preview. Dropping the card would hand the approver the redacted
  // argument summary for the one action whose content is the point, and an id
  // missing from the index at modal-open can be present when `run()`
  // re-resolves it — publishing on an approval that never saw the text. The
  // formatter states the unknown target as a caution instead, and nothing is
  // pinned. Critically it is still never SUBSTITUTED with the active worktree.
  it("previews the content but no worktree when the named selector is unusable", () => {
    expect(
      resolveMcpConfirmPreviewTarget("forge.createIssue", { cwd: "", title: "t" }, undefined)
    ).toEqual({
      kind: "forgeCreateIssue",
      worktreePath: undefined,
      title: "t",
      body: undefined,
      labels: undefined,
    });
  });

  it("previews the content but no worktree when none resolves at all", () => {
    mocks.getContext.mockReturnValue({});
    expect(resolveMcpConfirmPreviewTarget("forge.createIssue", { title: "t" }, undefined)).toEqual({
      kind: "forgeCreateIssue",
      worktreePath: undefined,
      title: "t",
      body: undefined,
      labels: undefined,
    });
  });

  it("builds the issue preview synchronously, with no fetch", async () => {
    const { lines } = await buildMcpConfirmPreview({
      kind: "forgeCreateIssue",
      worktreePath: "/repo/active",
      title: "Crash on startup",
      body: "line one\nline two",
      labels: ["bug"],
    });
    expect(lines[0]).toBe("Worktree: /repo/active");
    expect(lines.join("\n")).toContain("line two");
    expect(mocks.buildGitPreview).not.toHaveBeenCalled();
    expect(mocks.buildPreview).not.toHaveBeenCalled();
  });

  it("offers a spawning recipe's full terminal count, and nothing for a non-spawning one", async () => {
    const { useRecipeStore } = await import("@/store/recipeStore");
    useRecipeStore.setState({
      recipes: [
        {
          id: "recipe-1",
          name: "Fleet",
          projectId: "p1",
          terminals: [
            { type: "terminal", command: "a" },
            { type: "terminal", command: "b" },
          ],
          createdAt: 1,
        },
      ],
    });

    const spawning = await buildMcpConfirmPreview({
      kind: "recipe",
      recipeId: "recipe-1",
      resolvedRecipeId: "recipe-1",
      spawns: true,
    });
    expect(spawning.approvedRecipeRun).toEqual({
      recipeId: "recipe-1",
      terminalCount: 2,
      terminalsDigest: expect.stringMatching(/^[0-9a-f]{16}$/),
    });

    // recipe.delete / recipe.saveToRepo are gated and preview the same content,
    // but start nothing — there is no spawn for an approval to authorize.
    const naming = await buildMcpConfirmPreview({
      kind: "recipe",
      recipeId: "recipe-1",
      resolvedRecipeId: "recipe-1",
      spawns: false,
    });
    expect(naming.approvedRecipeRun).toBeUndefined();

    const missing = await buildMcpConfirmPreview({
      kind: "recipe",
      recipeId: "gone",
      resolvedRecipeId: "gone",
      spawns: true,
    });
    expect(missing.approvedRecipeRun).toBeUndefined();
    useRecipeStore.getState().reset();
  });

  it("builds the comment preview synchronously, with no fetch", async () => {
    const { lines } = await buildMcpConfirmPreview({
      kind: "forgeAddIssueComment",
      worktreePath: "/repo/active",
      issueNumber: 9,
      body: "still broken",
    });
    expect(lines).toContain("Issue: #9");
    expect(lines.join("\n")).toContain("still broken");
    expect(mocks.buildGitPreview).not.toHaveBeenCalled();
  });
});

describe("unseenTimeoutResult (#13392)", () => {
  it("tells an agent on a host where the prompt it raised actually was", () => {
    const message = (result: ReturnType<typeof unseenTimeoutResult>) =>
      result.ok ? "" : result.error.message;
    const fromHost = unseenTimeoutResult("studio-03");
    const fromHere = unseenTimeoutResult(undefined);

    // Same code for every caller: only the account of where differs.
    expect(fromHost).toMatchObject({ ok: false, error: { code: "CONFIRMATION_TIMEOUT" } });
    expect(fromHere).toMatchObject({ ok: false, error: { code: "CONFIRMATION_TIMEOUT" } });
    expect(message(fromHost)).toContain("machine the person works at");
    expect(message(fromHere)).not.toContain("machine the person works at");
  });
});
