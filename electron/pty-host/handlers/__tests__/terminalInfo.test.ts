import { describe, it, expect, expectTypeOf, vi } from "vitest";
import { mapTerminalInfo } from "../terminalInfo.js";
import type { HostContext } from "../types.js";
import type { PtyHostTerminalInfo } from "../../../../shared/types/pty-host.js";
import {
  clearPluginAgentRegistryForTests,
  setPluginAgentRegistry,
} from "../../../../shared/config/pluginAgentRegistry.js";

function createCtx(overrides: Partial<HostContext> = {}): HostContext {
  const ptyManager = {
    isInTrash: vi.fn(() => false),
    isClosing: vi.fn(() => false),
    getActivityTier: vi.fn(() => "active" as const),
    getSubmission: vi.fn(() => undefined),
    hasPendingSubmission: vi.fn(() => false),
    analysisObservedSince: vi.fn(() => 1_000),
  } as unknown as HostContext["ptyManager"];

  return {
    analysisWorkerPool: null,
    ptyManager,
    // The mapper only touches `ptyManager`; the rest of the surface is irrelevant
    // for these tests but must satisfy the structural type.
    pluginPtyManager: {} as HostContext["pluginPtyManager"],
    processTreeCache: {} as HostContext["processTreeCache"],
    terminalResourceMonitor: {} as HostContext["terminalResourceMonitor"],
    backpressureManager: {} as HostContext["backpressureManager"],
    ipcQueueManager: {} as HostContext["ipcQueueManager"],
    resourceGovernor: {} as HostContext["resourceGovernor"],
    packetFramer: {} as HostContext["packetFramer"],
    pauseCoordinators: new Map(),
    rendererConnections: new Map(),
    windowProjectMap: new Map(),
    fallbackEligibleProjects: new Set(),
    frozenViewProjects: new Set(),
    cachedViewProjects: new Set(),
    windowFocusedTerminalMap: new Map(),
    ipcDataMirrorTerminals: new Set(),
    visualBuffers: [],
    visualSignalView: null,
    analysisBuffer: null,
    ptyPool: null,
    initialPoolWarmDeferred: false,
    sendEvent: vi.fn(),
    getPauseCoordinator: vi.fn(),
    getOrCreatePauseCoordinator: vi.fn(),
    disconnectWindow: vi.fn(),
    rendererGone: vi.fn(),
    settleClosedReplyOwner: vi.fn(),
    recomputeActivityTiers: vi.fn(),
    tryReplayAndResume: vi.fn(),
    resumePausedTerminal: vi.fn(),
    createPortQueueManager: vi.fn(),
    createTerminalWorkerPortQueueManager: vi.fn(),
    terminalWorkerConnections: new Map(),
    disconnectTerminalWorkerPort: vi.fn(),
    getPausedDurationsSnapshot: vi.fn(() => []),
    getDropTallySnapshot: vi.fn(() => []),
    ...overrides,
  };
}

function makeTerminal(overrides: Record<string, unknown> = {}) {
  return {
    id: "term-1",
    projectId: "proj-1",
    kind: "terminal",
    launchAgentId: undefined,
    title: "bash",
    cwd: "/tmp",
    agentState: "idle",
    waitingReason: undefined,
    lastStateChange: 0,
    lastInputTime: 0,
    lastOutputTime: 0,
    spawnedAt: 0,
    isTrashed: undefined,
    trashExpiresAt: undefined,
    wasKilled: false,
    isExited: false,
    agentSessionId: undefined,
    agentLaunchFlags: undefined,
    agentModelId: undefined,
    worktreeId: undefined,
    agentPresetId: undefined,
    agentPresetColor: undefined,
    originalAgentPresetId: undefined,
    everDetectedAgent: false,
    detectedAgentId: undefined,
    detectedProcessIconId: undefined,
    ...overrides,
  } as Parameters<typeof mapTerminalInfo>[0];
}

describe("mapTerminalInfo", () => {
  it("reports an approval wait's kind back to main beside its reason (#18170)", () => {
    const ctx = createCtx();
    expect(
      mapTerminalInfo(
        makeTerminal({ agentState: "waiting", waitingReason: "approval", approvalKind: "trust" }),
        ctx
      )
    ).toMatchObject({ waitingReason: "approval", approvalKind: "trust" });
  });

  it("reports prompt input apart from held lines back to main (#18554)", () => {
    const unheldPromptInput = { lastForeignPromptInputAt: 1_500 };
    expect(mapTerminalInfo(makeTerminal({ unheldPromptInput }), createCtx())).toMatchObject({
      unheldPromptInput,
    });
  });

  it("reports the assistant stamp back to main", () => {
    // #10927: a spawn-time field present in four of five layers still vanishes
    // silently. Main's teardown and hydration paths only ever see the record
    // through this mapper, so dropping it here would quietly restore #12183.
    const ctx = createCtx();
    expect(mapTerminalInfo(makeTerminal({ isAssistantTerminal: true }), ctx)).toMatchObject({
      isAssistantTerminal: true,
    });
    expect(mapTerminalInfo(makeTerminal(), ctx).isAssistantTerminal).toBeUndefined();
  });

  // #17926: main's lease gate reads it here once a preserved exit has dropped its own record.
  it("reports a terminal placed in no project back to main", () => {
    const ctx = createCtx();
    for (const isExited of [false, true]) {
      expect(
        mapTerminalInfo(makeTerminal({ projectId: undefined, unplaced: true, isExited }), ctx)
      ).toMatchObject({ unplaced: true });
    }
    expect(mapTerminalInfo(makeTerminal(), ctx).unplaced).toBeUndefined();
  });

  it("reports a scheduled run's ids back to main, which stamps them on the session record", () => {
    // #15977: main's kill, shutdown and project-close captures read the run only
    // through this mapper.
    const ctx = createCtx();
    const run = { scheduleId: "schedule-1", runId: "run-1" };
    expect(mapTerminalInfo(makeTerminal({ scheduledRun: run }), ctx).scheduledRun).toEqual(run);
    expect(mapTerminalInfo(makeTerminal(), ctx).scheduledRun).toBeUndefined();
  });

  it("reports the account the launch ran on back to main, which names it on the session record", () => {
    // #18191: main's kill, shutdown and project-close captures read it only through this mapper.
    const ctx = createCtx();
    expect(mapTerminalInfo(makeTerminal({ agentAccountId: "work" }), ctx).agentAccountId).toBe(
      "work"
    );
    expect(mapTerminalInfo(makeTerminal(), ctx).agentAccountId).toBeUndefined();
    // #18598: and its folder, which a pane rebuilt with no snapshot relaunches in.
    expect(
      mapTerminalInfo(makeTerminal({ agentAccountDir: "/accounts/work" }), ctx).agentAccountDir
    ).toBe("/accounts/work");
  });

  it("reports the Claude store the launch env named, and nothing when it named none it could resolve", () => {
    // #16269: the subagent reader trusts only this field for which store a pane
    // writes to; dropped here, every account pane reads as store-unknown.
    const ctx = createCtx();
    expect(
      mapTerminalInfo(makeTerminal({ claudeConfigDir: "/accounts/work" }), ctx).claudeConfigDir
    ).toBe("/accounts/work");
    expect(mapTerminalInfo(makeTerminal(), ctx).claudeConfigDir).toBeUndefined();
  });

  it("forwards the Codex home the launch env named, so main can tell which account an agent is on", () => {
    // #17318: the sidebar's usage readout reads quota only for homes an agent runs in.
    const ctx = createCtx();
    expect(
      mapTerminalInfo(makeTerminal({ codexHome: "/accounts/codex-work" }), ctx).codexHome
    ).toBe("/accounts/codex-work");
    expect(mapTerminalInfo(makeTerminal(), ctx).codexHome).toBeUndefined();
  });

  it("reports a terminal whose agent a graceful shutdown is quitting as closing, though it still has a PTY", () => {
    const ctx = createCtx();
    (ctx.ptyManager.isClosing as ReturnType<typeof vi.fn>).mockImplementation(
      (id: string) => id === "term-1"
    );
    const result = mapTerminalInfo(makeTerminal({ id: "term-1" }), ctx);
    expect(result.isClosing).toBe(true);
    expect(result.hasPty).toBe(true);
    expect(mapTerminalInfo(makeTerminal({ id: "term-2" }), ctx).isClosing).toBe(false);
    expect(ctx.ptyManager.isClosing).toHaveBeenCalledWith("term-2");
  });

  it("derives isTrashed from ptyManager.isInTrash, not the raw record", () => {
    // Lesson #4753: the in-memory TerminalInfo object never carries a
    // populated `isTrashed` field; trash status lives in PtyManager's
    // separate registry. Reading the raw field always yielded undefined,
    // so the bug surfaced as "trashed terminals appear live".
    const isInTrash = vi.fn((id: string) => id === "term-1");
    const ctx = createCtx({
      ptyManager: {
        isInTrash,
        isClosing: vi.fn(() => false),
        getTrashExpiresAt: vi.fn(() => undefined),
        getActivityTier: vi.fn(() => "active" as const),
        hasPendingSubmission: vi.fn(() => false),
        analysisObservedSince: vi.fn(() => 1_000),
      } as unknown as HostContext["ptyManager"],
    });

    const t = makeTerminal({ id: "term-1", isTrashed: undefined });
    const result = mapTerminalInfo(t, ctx);

    expect(result.isTrashed).toBe(true);
    expect(isInTrash).toHaveBeenCalledWith("term-1");
  });

  it("reads a trashed terminal's grace expiry off the registry for the bulk queries", () => {
    // Only `get-terminal` hands in a record augmented with the expiry; the
    // bulk families pass the raw record, which never carries it (#15729).
    const getTrashExpiresAt = vi.fn((id: string) => (id === "term-1" ? 42_000 : undefined));
    const ptyManager = {
      isInTrash: vi.fn((id: string) => id === "term-1"),
      isClosing: vi.fn(() => false),
      getTrashExpiresAt,
      getActivityTier: vi.fn(() => "active" as const),
      hasPendingSubmission: vi.fn(() => false),
      analysisObservedSince: vi.fn(() => 1_000),
    } as unknown as HostContext["ptyManager"];
    const ctx = createCtx({ ptyManager });

    expect(mapTerminalInfo(makeTerminal({ id: "term-1" }), ctx).trashExpiresAt).toBe(42_000);
    expect(mapTerminalInfo(makeTerminal({ id: "term-2" }), ctx).trashExpiresAt).toBeUndefined();
    expect(getTrashExpiresAt).not.toHaveBeenCalledWith("term-2");
    // An augmented record's own expiry stands.
    expect(
      mapTerminalInfo(makeTerminal({ id: "term-1", trashExpiresAt: 7_000 }), ctx).trashExpiresAt
    ).toBe(7_000);
  });

  it("ignores a stale isTrashed flag on the raw terminal record", () => {
    // Even if the raw record carries a misleading `isTrashed: true`, the
    // mapper must defer to the PtyManager registry so the IPC payload
    // matches actual flow-control state.
    const ctx = createCtx({
      ptyManager: {
        isInTrash: vi.fn(() => false),
        isClosing: vi.fn(() => false),
        getActivityTier: vi.fn(() => "active" as const),
        hasPendingSubmission: vi.fn(() => false),
        analysisObservedSince: vi.fn(() => 1_000),
      } as unknown as HostContext["ptyManager"],
    });

    const t = makeTerminal({ isTrashed: true });
    const result = mapTerminalInfo(t, ctx);

    expect(result.isTrashed).toBe(false);
  });

  it("computes hasPty from the kill/exit flags", () => {
    const ctx = createCtx();
    expect(mapTerminalInfo(makeTerminal({ wasKilled: false, isExited: false }), ctx).hasPty).toBe(
      true
    );
    expect(mapTerminalInfo(makeTerminal({ wasKilled: true, isExited: false }), ctx).hasPty).toBe(
      false
    );
    expect(mapTerminalInfo(makeTerminal({ wasKilled: false, isExited: true }), ctx).hasPty).toBe(
      false
    );
  });

  it("reports isExited apart from hasPty, so a kill awaiting its exit still reads as live", () => {
    // Main's project counts tally from this field and must match the host's own
    // count, which keeps a killed terminal until its process actually exits.
    const ctx = createCtx();
    const killed = mapTerminalInfo(makeTerminal({ wasKilled: true, isExited: false }), ctx);
    expect(killed.hasPty).toBe(false);
    expect(killed.isExited).toBe(false);
    expect(mapTerminalInfo(makeTerminal({ wasKilled: true, isExited: true }), ctx).isExited).toBe(
      true
    );
  });

  it("forwards lastInputTime/lastOutputTime so idle detection can run (#10054)", () => {
    // IdleTerminalNotificationService reads these off get-all-terminals; if the
    // mapper drops them, idle computation falls back to "unknown activity" and
    // notifications never fire.
    const ctx = createCtx();
    const result = mapTerminalInfo(makeTerminal({ lastInputTime: 111, lastOutputTime: 222 }), ctx);
    expect(result.lastInputTime).toBe(111);
    expect(result.lastOutputTime).toBe(222);
  });

  it("forwards whose typed input it holds, so an assistant's next call can tell its own keys (#16094)", () => {
    const ctx = createCtx();
    const result = mapTerminalInfo(
      makeTerminal({
        lastTypedInputAt: 30,
        lastOwnedInput: { owner: "principal-a", at: 30 },
        lastForeignInputAt: 20,
      }),
      ctx
    );
    expect(result).toMatchObject({
      lastTypedInputAt: 30,
      lastOwnedInput: { owner: "principal-a", at: 30 },
      lastForeignInputAt: 20,
    });
  });

  it("forwards worktreeId so fleet rows keep their worktree attribution (#12078)", () => {
    // FleetSnapshotService copies worktreeId onto every FleetRunRow and the
    // palette groups on it; a dropped field files every agent under the single
    // "No worktree" heading no matter which worktree it actually runs in.
    const ctx = createCtx();
    const t = makeTerminal({ worktreeId: "/repo/.worktrees/feature" });

    expect(mapTerminalInfo(t, ctx).worktreeId).toBe(t.worktreeId);
  });

  it("forwards the output-progress timestamp, and leaves an unobserved one absent (#12428)", () => {
    const ctx = createCtx();
    expect(
      mapTerminalInfo(makeTerminal({ lastOutputChangeAt: 4242 }), ctx).lastOutputChangeAt
    ).toBe(4242);
    expect(mapTerminalInfo(makeTerminal(), ctx).lastOutputChangeAt).toBeUndefined();
  });

  it("forwards the usage-limit sighting to main, and leaves an unobserved one absent (#18511)", () => {
    const ctx = createCtx();
    expect(
      mapTerminalInfo(makeTerminal({ usageLimitObservedAt: 6_000 }), ctx).usageLimitObservedAt
    ).toBe(6_000);
    // A status read that asked after a submission gets it too.
    expect(
      mapTerminalInfo(makeTerminal({ usageLimitObservedAt: 6_000 }), ctx, "tok-1")
        .usageLimitObservedAt
    ).toBe(6_000);
    expect(mapTerminalInfo(makeTerminal(), ctx).usageLimitObservedAt).toBeUndefined();
  });

  it("reports whether a submission is still queued, keeping an explicit false (#13854)", () => {
    // Auto-sleep holds an agent awake on anything but an explicit false, so a
    // dropped field must read as unknown rather than as an empty queue.
    const hasPendingSubmission = vi.fn((id: string) => id === "busy");
    const ctx = createCtx({
      ptyManager: {
        isInTrash: vi.fn(() => false),
        isClosing: vi.fn(() => false),
        getActivityTier: vi.fn(() => "active" as const),
        hasPendingSubmission,
        analysisObservedSince: vi.fn(() => 1_000),
      } as unknown as HostContext["ptyManager"],
    });
    expect(mapTerminalInfo(makeTerminal({ id: "busy" }), ctx).hasPendingSubmission).toBe(true);
    expect(mapTerminalInfo(makeTerminal({ id: "idle" }), ctx).hasPendingSubmission).toBe(false);
  });

  it("reports since when a mirror has read the output, and nothing while none does (#13854)", () => {
    // A detached analysis backend or paused reads freeze agent state and the
    // visible-change stamp; auto-sleep must see that rather than read them.
    const paused = { isReadPaused: true };
    const ctx = createCtx({
      ptyManager: {
        isInTrash: vi.fn(() => false),
        isClosing: vi.fn(() => false),
        getActivityTier: vi.fn(() => "active" as const),
        hasPendingSubmission: vi.fn(() => false),
        analysisObservedSince: vi.fn((id: string) => (id === "detached" ? null : 4_200)),
      } as unknown as HostContext["ptyManager"],
      getPauseCoordinator: vi.fn((id: string) =>
        id === "paused" ? paused : { isReadPaused: false }
      ) as unknown as HostContext["getPauseCoordinator"],
    });
    expect(mapTerminalInfo(makeTerminal({ id: "live" }), ctx).outputObservedSince).toBe(4_200);
    expect(
      mapTerminalInfo(makeTerminal({ id: "detached" }), ctx).outputObservedSince
    ).toBeUndefined();
    expect(
      mapTerminalInfo(makeTerminal({ id: "paused" }), ctx).outputObservedSince
    ).toBeUndefined();
  });

  it("answers the Codex limit only when asked, judged on paused reads as unobserved (#17906)", () => {
    const stamp = { stamp: { seq: 3, run: "r1", observedAt: 4_000 } };
    const unobserved = { reset: { status: "unknown", reason: "not-observed" } };
    const answerCodexLimit = vi.fn((_id: string, _query: unknown, since: number | null) =>
      since === null ? unobserved : stamp
    );
    const ctx = createCtx({
      ptyManager: {
        isInTrash: vi.fn(() => false),
        isClosing: vi.fn(() => false),
        getActivityTier: vi.fn(() => "active" as const),
        hasPendingSubmission: vi.fn(() => false),
        analysisObservedSince: vi.fn(() => 4_200),
        answerCodexLimit,
      } as unknown as HostContext["ptyManager"],
      getPauseCoordinator: vi.fn((id: string) => ({
        isReadPaused: id === "paused",
      })) as unknown as HostContext["getPauseCoordinator"],
    });
    expect(mapTerminalInfo(makeTerminal(), ctx).codexLimit).toBeUndefined();
    expect(answerCodexLimit).not.toHaveBeenCalled();

    expect(mapTerminalInfo(makeTerminal({ id: "live" }), ctx, undefined, {}).codexLimit).toEqual(
      stamp
    );
    expect(answerCodexLimit).toHaveBeenLastCalledWith("live", {}, 4_200);
    const query = { seq: 3, run: "r1", evidence: null };
    mapTerminalInfo(makeTerminal({ id: "live" }), ctx, undefined, query);
    expect(answerCodexLimit).toHaveBeenLastCalledWith("live", query, 4_200);
    expect(
      mapTerminalInfo(makeTerminal({ id: "paused" }), ctx, undefined, query).codexLimit
    ).toEqual(unobserved);
    expect(answerCodexLimit).toHaveBeenLastCalledWith("paused", query, null);
  });

  it("emits exactly the field set the host response type declares", () => {
    // Compile-time only. Nearly every field on PtyHostTerminalInfo is optional,
    // so dropping one from the mapper still type-checks at all four call sites
    // — which is how #12078 shipped. Equality (not a subset check) is the point:
    // it also catches the mapper growing a field the wire type never declared,
    // which is how `lastObservedTitle` rode across undeclared for as long as it
    // did.
    expectTypeOf<keyof ReturnType<typeof mapTerminalInfo>>().toEqualTypeOf<
      keyof PtyHostTerminalInfo
    >();
  });

  it("reports the pty handle's live grid so restore can rebuild on it (#11718)", () => {
    // A renderer rebuilding a pane after a view eviction constructs its xterm at
    // 80×24 and has no other way to learn where the surviving PTY sits.
    const ctx = createCtx();
    const result = mapTerminalInfo(makeTerminal({ ptyProcess: { cols: 203, rows: 51 } }), ctx);
    expect(result.ptyCols).toBe(203);
    expect(result.ptyRows).toBe(51);
  });

  it("reports no grid for a dead record, whose last grid is not a live one", () => {
    const ctx = createCtx();
    const exited = mapTerminalInfo(
      makeTerminal({ isExited: true, ptyProcess: { cols: 203, rows: 51 } }),
      ctx
    );
    expect(exited.ptyCols).toBeUndefined();
    const killed = mapTerminalInfo(
      makeTerminal({ wasKilled: true, ptyProcess: { cols: 203, rows: 51 } }),
      ctx
    );
    expect(killed.ptyCols).toBeUndefined();
  });

  it("survives a throwing native dimension getter instead of failing the query", () => {
    // The getters are native and can throw once the pty is torn down. An
    // uncaught throw would take out the whole response: `get-terminal` degrades
    // to null (the record vanishes from restore) and the batch families lose an
    // entire shard.
    const ctx = createCtx();
    const throwing = makeTerminal({
      ptyProcess: {
        get cols(): number {
          throw new Error("pty gone");
        },
        get rows(): number {
          throw new Error("pty gone");
        },
      },
    });
    const result = mapTerminalInfo(throwing, ctx);
    expect(result.ptyCols).toBeUndefined();
    // The rest of the payload must still map — one dead field is not a dead record.
    expect(result.id).toBe("term-1");
    expect(result.hasPty).toBe(true);
  });

  it("narrows detectedAgentId to an agent the host recognises, dropping unknown values", () => {
    const ctx = createCtx();
    expect(mapTerminalInfo(makeTerminal({ detectedAgentId: "claude" }), ctx).detectedAgentId).toBe(
      "claude"
    );
    expect(
      mapTerminalInfo(makeTerminal({ detectedAgentId: "not-an-agent" }), ctx).detectedAgentId
    ).toBeUndefined();
  });

  it("keeps a plugin agent's id only while that agent holds an executable name (#16469)", () => {
    const ctx = createCtx();
    const pi = {
      id: "pi",
      name: "Pi",
      command: "pi",
      color: "#3366ff",
      iconId: "terminal",
      supportsContextInjection: false,
    };
    try {
      setPluginAgentRegistry({ pi: { ...pi, executableNames: ["pi"] } });
      expect(mapTerminalInfo(makeTerminal({ detectedAgentId: "pi" }), ctx).detectedAgentId).toBe(
        "pi"
      );
      setPluginAgentRegistry({ pi });
      expect(
        mapTerminalInfo(makeTerminal({ detectedAgentId: "pi" }), ctx).detectedAgentId
      ).toBeUndefined();
    } finally {
      clearPluginAgentRegistryForTests();
    }
  });
});

describe("mapTerminalInfo submission projection (#12337)", () => {
  function ctxWith(getSubmission: ReturnType<typeof vi.fn>): HostContext {
    return createCtx({
      ptyManager: {
        isInTrash: vi.fn(() => false),
        isClosing: vi.fn(() => false),
        getActivityTier: vi.fn(() => "active" as const),
        getSubmission,
        hasPendingSubmission: vi.fn(() => false),
        analysisObservedSince: vi.fn(() => 1_000),
      } as unknown as HostContext["ptyManager"],
    });
  }

  it("projects the record for the token the query named", () => {
    const getSubmission = vi.fn(() => ({ token: "tok-1", phase: "pty_written", at: 9 }));
    const t = makeTerminal({ id: "term-1" });

    const result = mapTerminalInfo(t, ctxWith(getSubmission), "tok-1");

    expect(getSubmission).toHaveBeenCalledWith("term-1", "tok-1");
    expect(result.submission).toEqual({ token: "tok-1", phase: "pty_written", at: 9 });
  });

  it("carries the derived output observation through untouched (#12478)", () => {
    // Derived by the queue at read time; the mapper must forward the whole
    // record rather than re-projecting the fields it happens to know about.
    const getSubmission = vi.fn(() => ({
      token: "tok-1",
      phase: "pty_written",
      at: 9,
      outputChangeAfterWriteAt: 1_500,
    }));

    const result = mapTerminalInfo(makeTerminal(), ctxWith(getSubmission), "tok-1");

    expect(result.submission).toEqual({
      token: "tok-1",
      phase: "pty_written",
      at: 9,
      outputChangeAfterWriteAt: 1_500,
    });
  });

  it("does not look up a submission when no token was named", () => {
    // This is the one conditional field on an otherwise unconditional mapper.
    // Every bulk query family (`get-all-terminals` and friends) omits the
    // argument, and must keep the payload it always had.
    const getSubmission = vi.fn(() => ({ token: "tok-1", phase: "pty_written" }));

    const result = mapTerminalInfo(makeTerminal(), ctxWith(getSubmission));

    expect(getSubmission).not.toHaveBeenCalled();
    expect(result.submission).toBeUndefined();
  });

  it("leaves the field absent when the terminal holds no record for the token", () => {
    const getSubmission = vi.fn(() => undefined);

    const result = mapTerminalInfo(makeTerminal(), ctxWith(getSubmission), "tok-missing");

    // Absent, not a fabricated `unknown`: synthesising that is the reader's
    // job, and only it knows whether the record was actually readable.
    expect(result.submission).toBeUndefined();
  });
});
