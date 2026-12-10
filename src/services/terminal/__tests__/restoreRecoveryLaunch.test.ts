import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddPanelOptions } from "@shared/types/addPanelOptions";
import type { PanelInstance, PtyPanelData } from "@shared/types/panel";

const storeState = vi.hoisted(() => ({
  panelsById: {} as Record<string, PanelInstance>,
  panelIds: [] as string[],
  addPanel: vi.fn(async (_options: AddPanelOptions): Promise<string | null> => null),
  trashPanel: vi.fn((_id: string) => {}),
  focusedId: null as string | null,
  maximizedId: null as string | null,
  maximizeTarget: null as { type: "panel" | "group"; id: string } | null,
  setFocused: vi.fn((_id: string | null) => {}),
  tabGroups: [] as { panelIds: string[]; activeTabId: string }[],
  getTabGroups: (_location: "grid", _worktreeId?: string) => storeState.tabGroups,
}));

const closing = vi.hoisted(() => new Set<string>());
vi.mock("@/services/terminal/optimisticPanelCloseIds", () => ({
  isOptimisticallyClosing: (id: string) => closing.has(id),
}));
const recordedCloses = vi.hoisted(() => [] as string[][]);
vi.mock("@/services/terminal/panelCloseHistory", () => ({
  prepareUserClose: (ids: string[]) => (commit: () => void) => {
    commit();
    recordedCloses.push(ids);
  },
}));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: { getState: () => storeState },
}));

vi.mock("@/services/agentResume", () => ({
  reconcileResumeLaunchFlags: (session: { agentLaunchFlags?: string[] }) =>
    session.agentLaunchFlags ?? [],
}));

vi.mock("@/utils/logger", () => ({ logError: vi.fn() }));

const reconcileMovedPanel = vi.hoisted(() => vi.fn());
vi.mock("@/services/terminal/crossWorktreeMove", () => ({ reconcileMovedPanel }));

const resolvedCli = vi.hoisted((): { path: string | undefined } => ({ path: undefined }));

vi.mock("@/utils/agentLaunchCommand", () => ({
  getCurrentLaunchCliDetail: async () => undefined,
  resolveAgentLaunchBaseCommand: (registryCommand: string) => resolvedCli.path ?? registryCommand,
}));

vi.mock("@/config/agents", () => ({
  getAgentConfig: (id: string) => ({ command: id }),
}));

const {
  buildRestoreRecoveryLaunchOptions,
  closableHeldIds,
  closeHeldPanes,
  getBulkResumeOutcome,
  heldForHostEndIds,
  launchFromRestoreRecovery,
  resumeAllHeldForHostEnd,
  siblingHeldSessionIds,
} = await import("../restoreRecoveryLaunch");

function heldPane(overrides: Partial<PtyPanelData> = {}): PtyPanelData {
  return {
    id: "pane-a",
    kind: "terminal",
    title: "Task A",
    titleMode: "user",
    location: "grid",
    worktreeId: "/worktrees/task-a",
    cwd: "/worktrees/task-a",
    conversationCwd: "/repo",
    cols: 80,
    rows: 24,
    launchAgentId: "codex",
    command: "codex --model gpt-5",
    agentLaunchFlags: ["--model", "gpt-5"],
    agentModelId: "gpt-5",
    env: { CODEX_HOME: "/profiles/work" },
    restoreRecovery: { reason: "sibling-owns-resume-latest-slot" },
    hasPty: false,
    ...overrides,
  };
}

const NO_INPUTS = { flags: undefined, baseCommand: undefined };

function livePane(id: string, sessionId: string, agentId = "codex"): PtyPanelData {
  return {
    id,
    kind: "terminal",
    title: id,
    location: "grid",
    cwd: "/repo",
    cols: 80,
    rows: 24,
    launchAgentId: agentId,
    agentSessionId: sessionId,
  };
}

beforeEach(() => {
  reconcileMovedPanel.mockReset();
  resolvedCli.path = undefined;
  storeState.panelsById = {};
  storeState.panelIds = [];
  storeState.addPanel.mockReset();
  storeState.trashPanel.mockReset();
  storeState.setFocused.mockReset();
  storeState.focusedId = null;
  storeState.maximizedId = null;
  storeState.maximizeTarget = null;
  storeState.tabGroups = [];
  recordedCloses.length = 0;
  closing.clear();
  storeState.addPanel.mockImplementation(async (options) => options.requestedId ?? null);
});

describe("buildRestoreRecoveryLaunchOptions (#12434)", () => {
  it("resumes the picked conversation in place, pinned to the destination", () => {
    const options = buildRestoreRecoveryLaunchOptions(
      heldPane(),
      { kind: "resume", sessionId: "sess-1" },
      { flags: ["--model", "gpt-5"], baseCommand: "/opt/bin/codex" }
    );

    expect(options).toMatchObject({
      kind: "terminal",
      requestedId: "pane-a",
      replacesRestoreRecovery: true,
      launchAgentId: "codex",
      cwd: "/worktrees/task-a",
      worktreeId: "/worktrees/task-a",
      agentSessionId: "sess-1",
      conversationCwd: "/repo",
      title: "Task A",
      titleMode: "user",
      location: "grid",
      env: { CODEX_HOME: "/profiles/work" },
      preserveMaximize: true,
    });
    // The probed executable, not the bare registry name the CLI may not be on PATH as.
    expect(options?.command).toBe(`/opt/bin/codex --model 'gpt-5' resume sess-1 -C '.'`);
    expect(options).not.toHaveProperty("restoreRecovery");
  });

  it("starts a new conversation where the pane runs, and forgets the old folder", () => {
    const options = buildRestoreRecoveryLaunchOptions(heldPane(), { kind: "fresh" }, NO_INPUTS);

    expect(options?.cwd).toBe("/worktrees/task-a");
    expect(options?.agentSessionId).toBeUndefined();
    expect(options?.conversationCwd).toBeUndefined();
  });

  it("reopens the held conversation from the account folder it is stored in (#17087)", () => {
    const store = { sessionId: "sess-1", configDir: "/home/me/.claude-company" };
    const pane = heldPane({
      launchAgentId: "claude",
      command: "claude",
      agentLaunchFlags: undefined,
      agentModelId: undefined,
      env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-personal" },
      restoreRecovery: { reason: "sibling-owns-resume-latest-slot", sessionId: "sess-1" },
      conversationStore: store,
    });

    expect(
      buildRestoreRecoveryLaunchOptions(pane, { kind: "resume", sessionId: "sess-1" }, NO_INPUTS)
        ?.conversationStore
    ).toEqual(store);
    expect(
      buildRestoreRecoveryLaunchOptions(pane, { kind: "resume", sessionId: "sess-2" }, NO_INPUTS)
        ?.conversationStore
    ).toBeUndefined();
    expect(
      buildRestoreRecoveryLaunchOptions(pane, { kind: "fresh" }, NO_INPUTS)?.conversationStore
    ).toBeUndefined();
  });

  it("starts new with the command restore built, preset overrides included", () => {
    // Restore built this with the pane's preset turning bypass off, which the
    // agent-level flag reconciliation handed in here knows nothing about.
    const options = buildRestoreRecoveryLaunchOptions(
      heldPane({ command: "/opt/bin/codex --model gpt-5", agentPresetId: "careful" }),
      { kind: "fresh" },
      {
        flags: ["--dangerously-bypass-approvals-and-sandbox", "--model", "gpt-5"],
        baseCommand: "/opt/bin/codex",
      }
    );

    expect(options?.command).toBe("/opt/bin/codex --model gpt-5");
  });

  // Claude reopens a conversation only in the folder it began in (#13509).
  it("resumes an agent bound to its conversation's folder there, and starts new where it lives", () => {
    const pane = heldPane({
      launchAgentId: "claude",
      command: "claude",
      agentLaunchFlags: undefined,
      env: undefined,
      restoreRecovery: { reason: "resume-deferred", sessionId: "sess-c" },
    });

    const resumed = buildRestoreRecoveryLaunchOptions(
      pane,
      { kind: "resume", sessionId: "sess-c" },
      NO_INPUTS
    );
    const fresh = buildRestoreRecoveryLaunchOptions(pane, { kind: "fresh" }, NO_INPUTS);

    expect(resumed?.cwd).toBe("/repo");
    expect(resumed?.conversationCwd).toBeUndefined();
    expect(resumed?.worktreeId).toBe("/worktrees/task-a");
    expect(fresh?.cwd).toBe("/worktrees/task-a");
  });

  it("launches nothing while the pane still has no destination", () => {
    const pane = heldPane({
      restoreRecovery: { reason: "destination-unavailable", awaitingDestination: true },
    });
    expect(buildRestoreRecoveryLaunchOptions(pane, { kind: "fresh" }, NO_INPUTS)).toBeNull();
  });

  it("launches nothing for a pane that isn't held, or has nowhere to render", () => {
    expect(
      buildRestoreRecoveryLaunchOptions(
        heldPane({ restoreRecovery: undefined }),
        { kind: "fresh" },
        NO_INPUTS
      )
    ).toBeNull();
    expect(
      buildRestoreRecoveryLaunchOptions(
        heldPane({ location: "trash" }),
        { kind: "fresh" },
        NO_INPUTS
      )
    ).toBeNull();
  });
});

describe("buildRestoreRecoveryLaunchOptions — restore provenance and the plugin hold (#14017)", () => {
  const provenance = {
    at: 5_000,
    disposition: "held" as const,
    lastSeen: { agentState: "idle" as const, at: 4_000 },
  };
  const pane = () =>
    heldPane({
      restoreProvenance: provenance,
      lastAgentObservation: { agentState: "idle", at: 4_000 },
      launchedByPluginId: "acme.orchestrator",
      holdOnRestart: true,
      restoreRecovery: { reason: "held-by-plugin" },
    });

  it("leaves the hold as a resume, keeping when restore ran and what it saw", () => {
    const options = buildRestoreRecoveryLaunchOptions(
      pane(),
      { kind: "resume", sessionId: "sess-1" },
      NO_INPUTS
    );

    expect(options?.restoreProvenance).toEqual({ ...provenance, disposition: "resume" });
  });

  it("leaves the hold as a fresh start", () => {
    const options = buildRestoreRecoveryLaunchOptions(pane(), { kind: "fresh" }, NO_INPUTS);

    expect(options?.restoreProvenance).toEqual({ ...provenance, disposition: "fresh" });
  });

  it.each([{ kind: "fresh" as const }, { kind: "resume" as const, sessionId: "sess-1" }])(
    "lets the user's $kind choice clear the plugin's hold, keeping its owner and what was seen",
    (choice) => {
      const options = buildRestoreRecoveryLaunchOptions(pane(), choice, NO_INPUTS);

      expect(options?.holdOnRestart).toBeUndefined();
      expect(options).toMatchObject({
        launchedByPluginId: "acme.orchestrator",
        lastAgentObservation: { agentState: "idle", at: 4_000 },
      });
    }
  );

  it("invents no provenance for a pane that carried none", () => {
    const options = buildRestoreRecoveryLaunchOptions(heldPane(), { kind: "fresh" }, NO_INPUTS);

    expect(options?.restoreProvenance).toBeUndefined();
  });
});

describe("buildRestoreRecoveryLaunchOptions — first prompt (#14592)", () => {
  const firstPrompt = { text: "Port the parser", via: "launch" as const, at: 1_000 };

  const heldWithConversation = () =>
    heldPane({
      firstPrompt,
      restoreRecovery: { reason: "sibling-owns-session-id", sessionId: "sess-1" },
    });

  it("keeps the record when the held pane resumes the conversation it was held with", () => {
    const options = buildRestoreRecoveryLaunchOptions(
      heldWithConversation(),
      { kind: "resume", sessionId: "sess-1" },
      NO_INPUTS
    );
    expect(options?.firstPrompt).toEqual(firstPrompt);
  });

  it("drops the record when another conversation is picked for the held pane", () => {
    const options = buildRestoreRecoveryLaunchOptions(
      heldWithConversation(),
      { kind: "resume", sessionId: "sess-2" },
      NO_INPUTS
    );
    expect(options).not.toBeNull();
    expect(options?.firstPrompt).toBeUndefined();
  });

  it("drops the record when the held pane starts a new conversation", () => {
    const options = buildRestoreRecoveryLaunchOptions(
      heldWithConversation(),
      { kind: "fresh" },
      NO_INPUTS
    );
    expect(options).not.toBeNull();
    expect(options?.firstPrompt).toBeUndefined();
  });
});

describe("siblingHeldSessionIds", () => {
  it("collects other panes' conversations for the same agent only", () => {
    const held = siblingHeldSessionIds(
      {
        "pane-a": livePane("pane-a", "own"),
        b: livePane("b", "sess-b"),
        c: livePane("c", "sess-c", "claude"),
      },
      "pane-a",
      "codex"
    );
    expect([...held]).toEqual(["sess-b"]);
  });
});

describe("launchFromRestoreRecovery (#12434)", () => {
  it("replaces the held pane under its own id", async () => {
    storeState.panelsById = { "pane-a": heldPane() };

    await expect(launchFromRestoreRecovery("pane-a", { kind: "fresh" })).resolves.toBe("launched");
    expect(storeState.addPanel).toHaveBeenCalledTimes(1);
    expect(storeState.addPanel.mock.calls[0]?.[0]).toMatchObject({
      requestedId: "pane-a",
      replacesRestoreRecovery: true,
    });
  });

  it("raises the move notice when a conversation resumes away from where the pane is filed (#13509)", async () => {
    const claude = {
      launchAgentId: "claude",
      command: "claude",
      agentLaunchFlags: undefined,
      env: undefined,
      restoreRecovery: { reason: "resume-deferred" as const, sessionId: "sess-c" },
    };
    storeState.panelsById = { "pane-a": heldPane(claude) };

    await launchFromRestoreRecovery("pane-a", { kind: "resume", sessionId: "sess-c" });

    expect(storeState.addPanel.mock.calls[0]?.[0].cwd).toBe("/repo");
    expect(reconcileMovedPanel).toHaveBeenCalledWith("pane-a", "/worktrees/task-a");

    reconcileMovedPanel.mockReset();
    storeState.panelsById = { "pane-a": heldPane(claude) };
    await launchFromRestoreRecovery("pane-a", { kind: "fresh" });

    expect(reconcileMovedPanel).not.toHaveBeenCalled();
  });

  it("launches the probed executable", async () => {
    resolvedCli.path = "/opt/bin/codex";
    storeState.panelsById = { "pane-a": heldPane() };

    await launchFromRestoreRecovery("pane-a", { kind: "resume", sessionId: "sess-1" });

    expect(storeState.addPanel.mock.calls[0]?.[0].command).toMatch(/^\/opt\/bin\/codex /);
  });

  it("refuses a conversation a sibling picked up while the list sat open", async () => {
    storeState.panelsById = { "pane-a": heldPane(), b: livePane("b", "sess-1") };

    await expect(
      launchFromRestoreRecovery("pane-a", { kind: "resume", sessionId: "sess-1" })
    ).resolves.toBe("held-elsewhere");
    expect(storeState.addPanel).not.toHaveBeenCalled();
  });

  it("lets only one of two panes picking the same conversation at once open it", async () => {
    storeState.panelsById = {
      "pane-a": heldPane(),
      "pane-b": heldPane({ id: "pane-b" }),
    };
    let release: (id: string) => void = () => {};
    storeState.addPanel.mockImplementationOnce(
      (options) =>
        new Promise<string | null>((resolve) => {
          release = () => resolve(options.requestedId ?? null);
        })
    );

    const first = launchFromRestoreRecovery("pane-a", { kind: "resume", sessionId: "sess-1" });
    const second = launchFromRestoreRecovery("pane-b", { kind: "resume", sessionId: "sess-1" });

    await expect(second).resolves.toBe("held-elsewhere");
    release("pane-a");
    await expect(first).resolves.toBe("launched");
    expect(storeState.addPanel).toHaveBeenCalledTimes(1);
  });

  it("ignores a second click on the same pane while its launch is in flight", async () => {
    storeState.panelsById = { "pane-a": heldPane() };
    let release: () => void = () => {};
    storeState.addPanel.mockImplementationOnce(
      (options) =>
        new Promise<string | null>((resolve) => {
          release = () => resolve(options.requestedId ?? null);
        })
    );

    const first = launchFromRestoreRecovery("pane-a", { kind: "fresh" });
    await expect(launchFromRestoreRecovery("pane-a", { kind: "fresh" })).resolves.toBe(
      "unavailable"
    );
    release();
    await expect(first).resolves.toBe("launched");
    expect(storeState.addPanel).toHaveBeenCalledTimes(1);
  });

  it("reports the store refusing the replacement, e.g. a pane closed mid-flight", async () => {
    storeState.panelsById = { "pane-a": heldPane() };
    storeState.addPanel.mockResolvedValueOnce(null);

    await expect(launchFromRestoreRecovery("pane-a", { kind: "fresh" })).resolves.toBe(
      "unavailable"
    );
  });

  it("does nothing for a pane that isn't held", async () => {
    storeState.panelsById = { "pane-a": livePane("pane-a", "sess-a") };

    await expect(launchFromRestoreRecovery("pane-a", { kind: "fresh" })).resolves.toBe(
      "unavailable"
    );
    expect(storeState.addPanel).not.toHaveBeenCalled();
  });
});

describe("resuming panes an unclean end held (#14382)", () => {
  const hostEnd = { cause: "external-kill" as const, at: 1_000 };
  const hostHeld = (id: string, overrides: Partial<PtyPanelData> = {}) =>
    heldPane({
      id,
      restoreRecovery: { reason: "host-ended-uncleanly", sessionId: `sess-${id}`, hostEnd },
      ...overrides,
    });

  it("names only panes it can resume without a choice, in the view's order", () => {
    const panels: Record<string, PanelInstance> = {
      b: hostHeld("b"),
      a: hostHeld("a"),
      noSession: hostHeld("noSession", {
        restoreRecovery: { reason: "host-ended-uncleanly", hostEnd },
      }),
      noDestination: hostHeld("noDestination", {
        restoreRecovery: {
          reason: "host-ended-uncleanly",
          sessionId: "sess-x",
          awaitingDestination: true,
        },
      }),
      trashed: hostHeld("trashed", { location: "trash" }),
      otherHold: heldPane({ id: "otherHold" }),
      live: livePane("live", "sess-live"),
    };

    expect(
      heldForHostEndIds(panels, [
        "a",
        "noSession",
        "noDestination",
        "trashed",
        "otherHold",
        "live",
        "b",
      ])
    ).toEqual(["a", "b"]);
  });

  it("resumes each one into its own conversation, one after another", async () => {
    storeState.panelsById = {
      a: hostHeld("a"),
      b: hostHeld("b"),
      other: heldPane({ id: "other" }),
    };
    storeState.panelIds = ["a", "other", "b"];

    await expect(resumeAllHeldForHostEnd()).resolves.toEqual(["launched", "launched"]);
    expect(storeState.addPanel.mock.calls.map((call) => call[0])).toMatchObject([
      { requestedId: "a", agentSessionId: "sess-a" },
      { requestedId: "b", agentSessionId: "sess-b" },
    ]);
  });

  it("waits for each launch before starting the next", async () => {
    storeState.panelsById = { a: hostHeld("a"), b: hostHeld("b") };
    storeState.panelIds = ["a", "b"];
    let releaseA: () => void = () => {};
    storeState.addPanel.mockImplementationOnce(
      (options) =>
        new Promise((resolve) => {
          releaseA = () => resolve(options.requestedId ?? null);
        })
    );

    const run = resumeAllHeldForHostEnd();
    await vi.waitFor(() => expect(storeState.addPanel).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(storeState.addPanel).toHaveBeenCalledTimes(1);

    releaseA();
    await expect(run).resolves.toEqual(["launched", "launched"]);
  });

  it("leaves what it couldn't start on that pane, and clears it once it starts", async () => {
    storeState.panelsById = {
      a: hostHeld("a"),
      live: livePane("live", "sess-a", "codex"),
    };
    storeState.panelIds = ["a"];

    await expect(resumeAllHeldForHostEnd()).resolves.toEqual(["held-elsewhere"]);
    expect(getBulkResumeOutcome("a")).toBe("held-elsewhere");

    delete storeState.panelsById.live;
    await resumeAllHeldForHostEnd();
    expect(getBulkResumeOutcome("a")).toBeUndefined();
  });

  it("runs once at a time, however many panes offer it", async () => {
    storeState.panelsById = { a: hostHeld("a") };
    storeState.panelIds = ["a"];

    const [first, second] = await Promise.all([
      resumeAllHeldForHostEnd(),
      resumeAllHeldForHostEnd(),
    ]);
    expect(first).toEqual(["launched"]);
    expect(second).toEqual([]);
    expect(storeState.addPanel).toHaveBeenCalledTimes(1);
  });

  it("skips a pane resumed or closed while the others launched", async () => {
    storeState.panelsById = { a: hostHeld("a"), b: hostHeld("b") };
    storeState.panelIds = ["a", "b"];
    storeState.addPanel.mockImplementation(async (options) => {
      delete storeState.panelsById.b;
      return options.requestedId ?? null;
    });

    await expect(resumeAllHeldForHostEnd()).resolves.toEqual(["launched"]);
    expect(storeState.addPanel).toHaveBeenCalledTimes(1);
  });
});

describe("closing every held pane with no process (#18408)", () => {
  const hostEnd = { cause: "external-kill" as const, at: 1_000 };

  it("names held panes of every reason, resumable or not, in the view's order", () => {
    const panels: Record<string, PanelInstance> = {
      resumable: heldPane({
        id: "resumable",
        restoreRecovery: { reason: "host-ended-uncleanly", sessionId: "sess-r", hostEnd },
      }),
      noSession: heldPane({ id: "noSession" }),
      noDestination: heldPane({
        id: "noDestination",
        restoreRecovery: { reason: "destination-unavailable", awaitingDestination: true },
      }),
      parked: heldPane({ id: "parked", location: "background" }),
      trashed: heldPane({ id: "trashed", location: "trash" }),
      withProcess: heldPane({ id: "withProcess", hasPty: true }),
      closingAlready: heldPane({ id: "closingAlready" }),
      live: livePane("live", "sess-live"),
    };
    closing.add("closingAlready");

    expect(
      closableHeldIds(panels, [
        "noDestination",
        "live",
        "trashed",
        "withProcess",
        "closingAlready",
        "resumable",
        "parked",
        "noSession",
      ])
    ).toEqual(["noDestination", "resumable", "parked", "noSession"]);
    // Resume all keeps its own, narrower set.
    expect(heldForHostEndIds(panels, Object.keys(panels))).toEqual(["resumable"]);
  });

  it("leaves out a pane whose launch is in flight", async () => {
    storeState.panelsById = { a: heldPane({ id: "a" }), b: heldPane({ id: "b" }) };
    storeState.panelIds = ["a", "b"];
    let release: () => void = () => {};
    storeState.addPanel.mockImplementationOnce(
      (options) =>
        new Promise((resolve) => {
          release = () => resolve(options.requestedId ?? null);
        })
    );

    const launch = launchFromRestoreRecovery("a", { kind: "fresh" });
    try {
      await vi.waitFor(() => expect(storeState.addPanel).toHaveBeenCalledTimes(1));
      expect(closableHeldIds(storeState.panelsById, storeState.panelIds)).toEqual(["b"]);

      closeHeldPanes(["a", "b"]);
      expect(storeState.trashPanel.mock.calls.map((call) => call[0])).toEqual(["b"]);
    } finally {
      release();
      await launch;
    }
  });

  it("trashes the confirmed panes as one undoable close", () => {
    storeState.panelsById = {
      a: heldPane({ id: "a", location: "dock" }),
      b: heldPane({ id: "b" }),
    };
    storeState.panelIds = ["a", "b"];

    closeHeldPanes(["a", "b"]);

    expect(storeState.trashPanel.mock.calls.map((call) => call[0])).toEqual(["a", "b"]);
    expect(recordedCloses).toEqual([["a", "b"]]);
  });

  it("leaves alone, and out of the undo step, a pane resumed or closed after the confirmation", () => {
    storeState.panelsById = {
      resumed: heldPane({ id: "resumed" }),
      started: heldPane({ id: "started" }),
      closed: heldPane({ id: "closed" }),
      kept: heldPane({ id: "kept" }),
      added: heldPane({ id: "added" }),
    };
    storeState.panelIds = ["resumed", "started", "closed", "kept", "added"];
    const confirmed = closableHeldIds(storeState.panelsById, [
      "resumed",
      "started",
      "closed",
      "kept",
    ]);

    storeState.panelsById.resumed = livePane("resumed", "sess-1");
    // Still marked held, but a process came up behind it.
    storeState.panelsById.started = heldPane({ id: "started", hasPty: true });
    storeState.panelsById.closed = heldPane({ id: "closed", location: "trash" });
    closeHeldPanes(confirmed);

    expect(storeState.trashPanel.mock.calls.map((call) => call[0])).toEqual(["kept"]);
    expect(recordedCloses).toEqual([["kept"]]);
  });

  it("hands focus to the tab its group shows, not the roster's first", () => {
    const tab = (id: string) => ({
      ...livePane(id, `sess-${id}`),
      worktreeId: "/worktrees/task-a",
    });
    storeState.panelsById = {
      a: heldPane({ id: "a" }),
      hidden: tab("hidden"),
      shown: tab("shown"),
    };
    storeState.panelIds = ["a", "hidden", "shown"];
    storeState.tabGroups = [
      { panelIds: ["a"], activeTabId: "a" },
      { panelIds: ["hidden", "shown"], activeTabId: "shown" },
    ];
    storeState.focusedId = "a";

    closeHeldPanes(["a"]);

    expect(storeState.setFocused).toHaveBeenCalledWith("shown");
  });

  describe("where focus goes when the focused pane closes", () => {
    const tab = (id: string) => ({
      ...livePane(id, `sess-${id}`),
      worktreeId: "/worktrees/task-a",
    });
    beforeEach(() => {
      storeState.panelsById = {
        a: heldPane({ id: "a" }),
        b: heldPane({ id: "b", location: "dock" }),
        sibling: tab("sibling"),
        hidden: tab("hidden"),
        shown: tab("shown"),
      };
      storeState.panelIds = ["a", "sibling", "b", "hidden", "shown"];
    });

    it("leaves it to the store when only a tab of the same group survives", () => {
      storeState.tabGroups = [{ panelIds: ["a", "sibling"], activeTabId: "a" }];
      storeState.focusedId = "a";
      closeHeldPanes(["a"]);
      expect(storeState.setFocused).not.toHaveBeenCalled();
    });

    it("hands it to a maximized pane that stays", () => {
      storeState.maximizedId = "sibling";
      storeState.maximizeTarget = { type: "panel", id: "sibling" };
      storeState.focusedId = "b";
      closeHeldPanes(["b"]);
      expect(storeState.setFocused).toHaveBeenCalledWith("sibling");
    });

    it("leaves it to a maximized group, which repairs its own focus", () => {
      storeState.maximizedId = "sibling";
      storeState.maximizeTarget = { type: "group", id: "group-1" };
      storeState.focusedId = "b";
      closeHeldPanes(["b"]);
      expect(storeState.setFocused).not.toHaveBeenCalled();
    });

    it("picks the shown tab once the maximized pane itself closes", () => {
      storeState.maximizedId = "a";
      storeState.maximizeTarget = { type: "panel", id: "a" };
      storeState.tabGroups = [
        { panelIds: ["a"], activeTabId: "a" },
        { panelIds: ["hidden", "shown"], activeTabId: "shown" },
      ];
      storeState.focusedId = "a";
      closeHeldPanes(["a"]);
      expect(storeState.setFocused).toHaveBeenCalledWith("shown");
    });
  });

  it("leaves focus to the store when the focused pane isn't one it closes", () => {
    storeState.panelsById = { a: heldPane({ id: "a" }), live: livePane("live", "sess-live") };
    storeState.panelIds = ["a", "live"];
    storeState.focusedId = "live";

    closeHeldPanes(["a"]);

    expect(storeState.trashPanel).toHaveBeenCalledWith("a");
    expect(storeState.setFocused).not.toHaveBeenCalled();
  });

  it("closes nothing when nothing confirmed is still held", () => {
    storeState.panelsById = { a: livePane("a", "sess-a") };
    storeState.panelIds = ["a"];

    closeHeldPanes(["a", "gone"]);

    expect(storeState.trashPanel).not.toHaveBeenCalled();
    expect(recordedCloses).toEqual([]);
  });
});
