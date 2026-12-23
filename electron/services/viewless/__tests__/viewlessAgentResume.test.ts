import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../ipc/channels.js";
import type { AgentSessionRecord } from "../../../../shared/types/ipc/agentSessionHistory.js";
import type { PanelSnapshot, ProjectState } from "../../../../shared/types/project.js";
import type { AgentSettings } from "../../../../shared/types/agentSettings.js";
import type { ViewlessTerminalRecord } from "../ViewlessActionExecutor.js";
import {
  _resetHostStartedTerminalsForTesting,
  hostStartedTerminals,
  noteHostStartedTerminal,
} from "../hostStartedTerminals.js";
import {
  resumeAgentSessionAsPane,
  type AgentSessionPaneRequest,
  type AgentSessionPaneRuntime,
} from "../viewlessAgentResume.js";
import { makeDeps, makeHosts, makePty, makeWorktree, PROJECT } from "./viewlessTestDeps.js";
import type { SpawnOutcome } from "../../assistants/assistantLaunch.js";

const WORKTREE = makeWorktree({
  id: "/repo-wt/feature",
  worktreeId: "/repo-wt/feature",
  path: "/repo-wt/feature",
  branch: "feature",
  gitDir: "/repo/.git/worktrees/feature",
  isMainWorktree: false,
  isCurrent: false,
});

const SESSION = "6f1c2a9e-0000-4000-8000-000000000001";

const REQUEST: AgentSessionPaneRequest = {
  projectId: PROJECT.id,
  worktreeId: WORKTREE.id,
  agentId: "claude",
  sessionId: SESSION,
};

function resumeDeps(
  options: {
    terminals?: Record<string, ViewlessTerminalRecord>;
    sessions?: AgentSessionRecord[];
    state?: ProjectState | null;
    settings?: AgentSettings | null;
    degraded?: boolean;
  } = {}
) {
  const pty = {
    ...makePty(options.terminals ?? {}),
    getAllTerminalsWithCompletenessAsync: vi.fn(async () => ({
      terminals: Object.entries(options.terminals ?? {}).map(([id, record]) => ({
        projectId: PROJECT.id,
        ...record,
        id,
      })),
      degraded: options.degraded ?? false,
    })),
  };
  const made = makeDeps(
    { getPtyReader: () => pty, getWorkspaceHosts: () => makeHosts() },
    { worktrees: [makeWorktree(), WORKTREE], state: options.state ?? null }
  );
  made.deps.agents.getSettings = async () => options.settings ?? null;
  const base = made.invoke.getMockImplementation()!;
  made.invoke.mockImplementation(async (projectId, channel, args) =>
    channel === CHANNELS.AGENT_SESSION_LIST
      ? (options.sessions ?? [])
      : base(projectId, channel, args)
  );
  return { ...made, pty };
}

function makeRuntime(overrides: Partial<AgentSessionPaneRuntime> = {}) {
  return {
    isDirectory: vi.fn(async (_path: string) => true),
    confirmSpawn: vi.fn(async (_terminalId: string, spawn: () => Promise<void>) => {
      await spawn();
      return { started: true } as SpawnOutcome;
    }),
    ...overrides,
  };
}

function spawns(invoke: ReturnType<typeof makeDeps>["invoke"]) {
  return invoke.mock.calls
    .filter(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)
    .map(([, , args]) => args[0] as Record<string, unknown> & { id: string; command: string });
}

function savedPane(state: ProjectState | null, id: string): PanelSnapshot | undefined {
  return state?.terminals.find((terminal) => terminal.id === id);
}

function record(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
  return {
    sessionId: SESSION,
    agentId: "claude",
    worktreeId: WORKTREE.id,
    title: "Claude",
    projectId: PROJECT.id,
    savedAt: 1,
    ...overrides,
  };
}

afterEach(() => {
  _resetHostStartedTerminalsForTesting();
});

describe("resumeAgentSessionAsPane", () => {
  it("spawns the resumed session in its worktree and records it in the saved layout", async () => {
    const { deps, invoke, store } = resumeDeps();
    const runtime = makeRuntime();

    const result = await resumeAgentSessionAsPane(REQUEST, deps, runtime);

    expect(result).toMatchObject({
      status: "launched",
      projectId: PROJECT.id,
      worktreeId: WORKTREE.id,
      cwd: WORKTREE.path,
      savedInLayout: true,
    });
    const terminalId = (result as { terminalId: string }).terminalId;
    const [payload] = spawns(invoke);
    expect(payload).toMatchObject({
      id: terminalId,
      kind: "terminal",
      projectId: PROJECT.id,
      cwd: WORKTREE.path,
      worktreeId: WORKTREE.id,
      launchAgentId: "claude",
      agentSessionId: SESSION,
      // A conversation the CLI never wrote fails the spawn, never starts afresh under the id.
      exactResume: true,
      actionContext: { projectId: PROJECT.id, focusedTerminalId: terminalId },
    });
    // The CLI found by the probe, reopening exactly this conversation.
    expect(payload!.command).toMatch(/^\/usr\/local\/bin\/claude\b/);
    expect(payload!.command).toContain(`--resume ${SESSION}`);
    expect(runtime.confirmSpawn).toHaveBeenCalledWith(terminalId, expect.any(Function));

    expect(savedPane(store.read(), terminalId)).toMatchObject({
      kind: "terminal",
      location: "grid",
      worktreeId: WORKTREE.id,
      worktreeGitDir: WORKTREE.gitDir,
      launchAgentId: "claude",
      agentSessionId: SESSION,
      cwd: WORKTREE.path,
    });
    expect(savedPane(store.read(), terminalId)?.command).toContain(`--resume ${SESSION}`);
    expect(hostStartedTerminals(PROJECT.id).map((terminal) => terminal.id)).toEqual([terminalId]);
  });

  it("resumes in the journaled directory with its flags reconciled against the settings", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [
        record({
          cwd: "/repo-wt/feature/packages/app",
          agentLaunchFlags: ["--model", "opus", "--dangerously-skip-permissions"],
        }),
      ],
      settings: { agents: {}, globalSkipPermissions: false } as AgentSettings,
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "launched", cwd: "/repo-wt/feature/packages/app" });
    const [payload] = spawns(invoke);
    expect(payload!.cwd).toBe("/repo-wt/feature/packages/app");
    expect(payload!.command).toMatch(/--model '?opus'? --resume /);
    expect(payload!.command).not.toContain("--dangerously-skip-permissions");
    expect(payload!.agentLaunchFlags).toEqual(["--model", "opus"]);
    expect(savedPane(store.read(), payload!.id)?.agentLaunchFlags).toEqual(["--model", "opus"]);
  });

  it("drops a retired model from the journaled launch, as a view's resume does", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [record({ agentId: "copilot", agentLaunchFlags: ["--model", "gpt-5.4"] })],
    });

    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, agentId: "copilot" },
      deps,
      makeRuntime()
    );

    expect(result).toMatchObject({ status: "launched" });
    const [payload] = spawns(invoke);
    expect(payload!.command).toContain(`--resume=${SESSION}`);
    expect(payload!.command).not.toContain("gpt-5.4");
    expect(savedPane(store.read(), payload!.id)?.command).not.toContain("gpt-5.4");
  });

  it("keeps no launch flags for a session the journal holds none for", async () => {
    const { deps, invoke, store } = resumeDeps({
      settings: { agents: {}, globalSkipPermissions: true } as AgentSettings,
    });

    await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    const [payload] = spawns(invoke);
    expect(payload!.command).toContain("--dangerously-skip-permissions");
    expect(payload!.agentLaunchFlags).toBeUndefined();
    expect(savedPane(store.read(), payload!.id)?.agentLaunchFlags).toBeUndefined();
  });

  it("launches with the agent's fixed args for a session the journal holds no flags for (#18565)", async () => {
    const { deps, invoke, store } = resumeDeps();

    await resumeAgentSessionAsPane({ ...REQUEST, agentId: "mistral" }, deps, makeRuntime());

    const [payload] = spawns(invoke);
    expect(payload!.command).toMatch(new RegExp(`^\\S+ --trust --resume ${SESSION}$`));
    const saved = savedPane(store.read(), payload!.id);
    expect(saved?.command).toBe(payload!.command);
    expect(saved?.agentLaunchFlags).toBeUndefined();
  });

  it.each([
    ["absent", undefined],
    ["blank", "   "],
  ])("refuses with no session id (%s)", async (_label, sessionId) => {
    const { deps, invoke } = resumeDeps();
    const result = await resumeAgentSessionAsPane({ ...REQUEST, sessionId }, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "no-session-id" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([["--last"], ["latest"], ["LAST"], ["two words"], ["../x"]])(
    "refuses %s, which isn't an exact session",
    async (sessionId) => {
      const { deps, invoke } = resumeDeps();
      const result = await resumeAgentSessionAsPane({ ...REQUEST, sessionId }, deps, makeRuntime());
      expect(result).toMatchObject({ status: "refused", reason: "no-session-id" });
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["aider", "no-resume-support"],
    ["crush", "no-resume-support"],
    ["not-an-agent", "unknown-agent"],
  ])("refuses %s, which can't reopen a session by id", async (agentId, reason) => {
    const { deps, invoke } = resumeDeps();
    const result = await resumeAgentSessionAsPane({ ...REQUEST, agentId }, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("launches nothing once the caller has given up, and still launches for one that hasn't", async () => {
    const { deps, invoke, store } = resumeDeps();
    const controller = new AbortController();
    const runtime = makeRuntime({
      // Given up while the launch was being prepared, just before the spawn.
      isDirectory: vi.fn(async () => {
        controller.abort();
        return true;
      }),
    });

    await expect(
      resumeAgentSessionAsPane({ ...REQUEST, signal: controller.signal }, deps, runtime)
    ).resolves.toMatchObject({ status: "refused", reason: "cancelled" });
    expect(spawns(invoke)).toEqual([]);
    expect(runtime.confirmSpawn).not.toHaveBeenCalled();
    expect(store.read()?.terminals ?? []).toEqual([]);

    await expect(
      resumeAgentSessionAsPane(
        { ...REQUEST, signal: new AbortController().signal },
        deps,
        makeRuntime()
      )
    ).resolves.toMatchObject({ status: "launched" });
  });

  it("launches for a caller that joined a launch its own caller gave up on", async () => {
    const { deps, invoke } = resumeDeps();
    const abandoned = new AbortController();
    const first = resumeAgentSessionAsPane(
      { ...REQUEST, signal: abandoned.signal },
      deps,
      makeRuntime({ isDirectory: vi.fn(async () => (abandoned.abort(), true)) })
    );
    const joined = resumeAgentSessionAsPane(
      { ...REQUEST, signal: new AbortController().signal },
      deps,
      makeRuntime()
    );

    await expect(first).resolves.toMatchObject({ status: "refused", reason: "cancelled" });
    await expect(joined).resolves.toMatchObject({ status: "launched" });
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("refuses a project it doesn't know", async () => {
    const { deps } = resumeDeps();
    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, projectId: "elsewhere" },
      deps,
      makeRuntime()
    );
    expect(result).toMatchObject({ status: "refused", reason: "unknown-project" });
  });

  it("refuses when the worktree is no longer listed", async () => {
    const { deps, invoke } = resumeDeps();
    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, worktreeId: "/repo-wt/deleted" },
      deps,
      makeRuntime()
    );
    expect(result).toMatchObject({ status: "refused", reason: "worktree-gone" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it.each([
    ["missing", async () => false],
    ["unreadable", async (): Promise<boolean> => Promise.reject(new Error("ENOENT"))],
  ])("refuses when the session's directory is %s", async (_label, isDirectory) => {
    const { deps, invoke } = resumeDeps();
    const runtime = makeRuntime({ isDirectory: vi.fn(isDirectory) });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, runtime);
    expect(result).toMatchObject({ status: "refused", reason: "worktree-gone" });
    expect(runtime.isDirectory).toHaveBeenCalledWith(WORKTREE.path);
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses when no workspace host can list the worktrees", async () => {
    const { deps } = resumeDeps();
    deps.getWorkspaceHosts = () => null;
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "worktrees-unavailable" });
  });

  it("refuses when listing the worktrees fails", async () => {
    const { deps, invoke } = resumeDeps();
    const hosts = makeHosts();
    hosts.waitForReady.mockRejectedValue(new Error("host crashed"));
    deps.getWorkspaceHosts = () => hosts;
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "worktrees-unavailable" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses when the session history can't be read", async () => {
    const { deps, invoke } = resumeDeps();
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      if (channel === CHANNELS.AGENT_SESSION_LIST) throw new Error("history unreadable");
      return base(projectId, channel, args);
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "history-unavailable" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it.each([
    ["the journal places it in another worktree", { sessions: [record({ worktreeId: "/repo" })] }],
    [
      "its journaled directory is outside the worktree",
      { sessions: [record({ worktreeId: null, cwd: "/repo/src" })] },
    ],
    [
      "its directory walks out of the worktree",
      { sessions: [record({ cwd: "/repo-wt/feature/child/../app" })] },
    ],
  ])("refuses to relaunch a session elsewhere when %s", async (_label, options) => {
    const { deps, invoke } = resumeDeps(options);
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "other-worktree" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("resumes in the caller's directory when the journal holds none", async () => {
    const { deps, invoke } = resumeDeps();
    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, cwd: "/repo-wt/feature/packages/web" },
      deps,
      makeRuntime()
    );
    expect(result).toMatchObject({ status: "launched", cwd: "/repo-wt/feature/packages/web" });
    expect(spawns(invoke)[0]!.cwd).toBe("/repo-wt/feature/packages/web");
  });

  it("prefers the journaled directory to the caller's", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [record({ cwd: "/repo-wt/feature/packages/app" })],
    });
    await resumeAgentSessionAsPane(
      { ...REQUEST, cwd: "/repo-wt/feature/packages/web" },
      deps,
      makeRuntime()
    );
    expect(spawns(invoke)[0]!.cwd).toBe("/repo-wt/feature/packages/app");
  });

  it("refuses a journaled directory outside the worktree whatever the caller passes", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [record({ worktreeId: null, cwd: "/other/repo" })],
    });
    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, cwd: WORKTREE.path },
      deps,
      makeRuntime()
    );
    expect(result).toMatchObject({ status: "refused", reason: "other-worktree" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses a caller's directory outside the worktree", async () => {
    const { deps } = resumeDeps();
    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, cwd: "/somewhere/else" },
      deps,
      makeRuntime()
    );
    expect(result).toMatchObject({ status: "refused", reason: "other-worktree" });
  });

  it("returns the pane already holding the session instead of launching another", async () => {
    const { deps, invoke } = resumeDeps({
      terminals: {
        "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id, hasPty: true },
      },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "background" } as PanelSnapshot],
      },
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toEqual({
      status: "existing",
      projectId: PROJECT.id,
      worktreeId: WORKTREE.id,
      terminalId: "pane-1",
    });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses rather than guess when only a pane's saved record names the session", async () => {
    const { deps, invoke } = resumeDeps({
      terminals: {
        "pane-1": {
          launchAgentId: "claude",
          agentSessionId: "the-launched-run",
          agentIncarnation: 1,
          detectedAgentId: "claude",
          worktreeId: WORKTREE.id,
        },
      },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [
          {
            id: "pane-1",
            kind: "terminal",
            location: "grid",
            agentSessionId: SESSION,
          } as PanelSnapshot,
        ],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "terminals-unavailable" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("launches when the only pane naming the session is in the trash", async () => {
    const { deps, invoke } = resumeDeps({
      terminals: {
        "pane-1": { launchAgentId: "claude", agentIncarnation: 1, worktreeId: WORKTREE.id },
      },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [
          {
            id: "pane-1",
            kind: "terminal",
            location: "trash",
            agentSessionId: SESSION,
          } as PanelSnapshot,
        ],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched" });
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("returns a pane main started that no layout save has placed yet", async () => {
    noteHostStartedTerminal(PROJECT.id, "pane-1", { location: "grid", worktreeId: WORKTREE.id });
    const { deps } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "existing", terminalId: "pane-1" });
  });

  // The fleet a restart leaves (#16341): the pane sits at its shell, and both its
  // terminal and its saved record still name the session it was running.
  it("launches beside a pane back at its shell whose saved record names the session", async () => {
    const { deps, invoke } = resumeDeps({
      terminals: {
        "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id, agentState: "exited" },
      },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [
          { id: "pane-1", kind: "terminal", location: "grid", agentSessionId: SESSION },
        ] as PanelSnapshot[],
      },
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "launched" });
    expect(spawns(invoke)).toHaveLength(1);
  });

  it.each([
    ["trashed", { isTrashed: true }],
    ["being closed", { isClosing: true }],
    ["exited", { isExited: true }],
    ["back at its shell", { agentState: "exited" }],
    ["an assistant", { isAssistantTerminal: true }],
    ["taken over by a later agent", { agentIncarnation: 1 }],
    ["running another agent now", { launchAgentId: "claude", detectedAgentId: "codex" }],
    ["holding another session", { agentSessionId: "another" }],
  ])("launches beside a terminal that is %s", async (_label, overrides) => {
    const { deps, invoke } = resumeDeps({
      terminals: {
        "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id, ...overrides },
      },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "grid" } as PanelSnapshot],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched" });
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("returns a holder filed under another worktree, with where it is filed (#18009)", async () => {
    // A live move refiled the pane; its agent still holds the conversation.
    const { deps, invoke } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: "/repo" } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "grid" } as PanelSnapshot],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toEqual({
      status: "existing",
      projectId: PROJECT.id,
      worktreeId: "/repo",
      terminalId: "pane-1",
    });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("returns that holder before refusing what would only stop a new launch", async () => {
    // The journal still places the session where the conversation began, which
    // would refuse a relaunch in the caller's worktree.
    const { deps, invoke } = resumeDeps({
      sessions: [record({ worktreeId: "/repo" })],
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "grid" } as PanelSnapshot],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "existing", terminalId: "pane-1" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("files a holder the host places nowhere by its saved pane", async () => {
    const { deps } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [
          { id: "pane-1", kind: "terminal", location: "grid", worktreeId: "/repo" },
        ] as PanelSnapshot[],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "existing", worktreeId: "/repo" });
  });

  it("launches beside a holder the saved layout keeps in the trash", async () => {
    const { deps } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "trash" } as PanelSnapshot],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched" });
  });

  it("launches beside a holder the saved layout shows as a dialog", async () => {
    const { deps } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "dialog" } as PanelSnapshot],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched" });
  });

  it("returns an existing pane even at the panel limit", async () => {
    const { deps, invoke } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: Array.from({ length: 400 }, (_, index) => ({
          id: index === 0 ? "pane-1" : `other-${index}`,
          kind: "terminal",
          location: "grid",
        })) as PanelSnapshot[],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "existing", terminalId: "pane-1" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses a new pane at the panel limit", async () => {
    const { deps, invoke } = resumeDeps({
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: Array.from({ length: 400 }, (_, index) => ({
          id: `other-${index}`,
          kind: "terminal",
          location: "grid",
        })) as PanelSnapshot[],
      },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "panel-limit" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("returns a pane that started holding the session while the launch was being prepared", async () => {
    const terminals: Record<string, ViewlessTerminalRecord> = {};
    const { deps, invoke } = resumeDeps({
      terminals,
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "grid" } as PanelSnapshot],
      },
    });
    deps.agents.getSettings = async () => {
      terminals["pane-1"] = { agentSessionId: SESSION, worktreeId: WORKTREE.id };
      return null;
    };
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "existing", terminalId: "pane-1" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("returns an existing pane even when the CLI can no longer launch", async () => {
    const { deps } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
      state: {
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "pane-1", kind: "terminal", location: "grid" } as PanelSnapshot],
      },
    });
    deps.agents.getCliDetail = async () => ({ state: "missing", via: "which" }) as never;
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "existing", terminalId: "pane-1" });
  });

  it("refuses rather than duplicate a holder nothing places", async () => {
    const { deps, invoke } = resumeDeps({
      terminals: { "pane-1": { agentSessionId: SESSION, worktreeId: WORKTREE.id } },
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "terminals-unavailable" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses when the saved layout can't be read", async () => {
    const { deps, invoke, store } = resumeDeps();
    store.getProjectState.mockRejectedValue(new Error("state unreadable"));
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "terminals-unavailable" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses when not every terminal host answered", async () => {
    const { deps, invoke } = resumeDeps({ degraded: true });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "terminals-unavailable" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it("refuses a CLI that can't launch", async () => {
    const { deps, invoke } = resumeDeps();
    deps.agents.getCliDetail = async () => ({ state: "missing", via: "which" }) as never;
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "missing-cli" });
    expect(spawns(invoke)).toHaveLength(0);
  });

  it.each(["EACCES", "PROJECT_NOT_READY"] as const)(
    "records nothing when the pty-host reports the spawn failed, and names its code %s (#18190)",
    async (code) => {
      const { deps, store } = resumeDeps();
      const runtime = makeRuntime({
        confirmSpawn: vi.fn(async (_id: string, spawn: () => Promise<void>) => {
          await spawn();
          return { started: false, code } as SpawnOutcome;
        }),
      });
      const result = await resumeAgentSessionAsPane(REQUEST, deps, runtime);
      expect(result).toMatchObject({ status: "refused", reason: "spawn-failed" });
      expect(result.status === "refused" && result.message).toMatch(new RegExp(`\\b${code}\\b`));
      expect(store.read()?.terminals ?? []).toHaveLength(0);
    }
  );

  it("still refuses a failed start the pty-host gave no code for", async () => {
    const { deps } = resumeDeps();
    const runtime = makeRuntime({
      confirmSpawn: vi.fn(async (_id: string, spawn: () => Promise<void>) => {
        await spawn();
        return { started: false } as SpawnOutcome;
      }),
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, runtime);
    expect(result).toMatchObject({ status: "refused", reason: "spawn-failed" });
    expect(result.status === "refused" && result.message).not.toMatch(/undefined|reported/);
  });

  it("refuses a conversation the store lacks as its own reason, with the handler's naming of that store (#18190)", async () => {
    const { deps, invoke, store } = resumeDeps();
    const base = invoke.getMockImplementation()!;
    const message = "Not in $HOME/.claude-work/projects.";
    invoke.mockImplementation(async (projectId, channel, args) => {
      if (channel === CHANNELS.TERMINAL_SPAWN) {
        throw Object.assign(new Error(message), { code: "CLAUDE_CONVERSATION_NOT_FOUND" });
      }
      return base(projectId, channel, args);
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toEqual({ status: "refused", reason: "no-conversation", message });
    expect(store.read()?.terminals ?? []).toHaveLength(0);
  });

  it("classifies the refusal by its code, never by its wording", async () => {
    const { deps, invoke } = resumeDeps();
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      if (channel === CHANNELS.TERMINAL_SPAWN) {
        throw new Error("No Claude conversation for this session is in $HOME/.claude/projects.");
      }
      return base(projectId, channel, args);
    });
    await expect(resumeAgentSessionAsPane(REQUEST, deps, makeRuntime())).resolves.toMatchObject({
      status: "refused",
      reason: "spawn-failed",
    });
  });

  it("keeps a host path in the handler's error out of the refusal", async () => {
    const { deps, invoke } = resumeDeps();
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      if (channel === CHANNELS.TERMINAL_SPAWN) {
        throw new Error("Cannot launch CLI: /Users/someone/.npm/bin/claude");
      }
      return base(projectId, channel, args);
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "spawn-failed" });
    expect(result.status === "refused" && result.message).toContain("Cannot launch CLI");
    expect(result.status === "refused" && result.message).not.toContain("/Users/someone");
  });

  it("refuses when the spawn handler rejects", async () => {
    const { deps, invoke, store } = resumeDeps();
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      if (channel === CHANNELS.TERMINAL_SPAWN) throw new Error("spawn queue full");
      return base(projectId, channel, args);
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "refused", reason: "spawn-failed" });
    expect(result.status === "refused" && result.message).toContain("spawn queue full");
    expect(store.read()?.terminals ?? []).toHaveLength(0);
  });

  it("reports a running pane the layout couldn't take", async () => {
    const { deps, store } = resumeDeps();
    store.enqueueProjectStateUpdate.mockRejectedValueOnce(new Error("disk full"));
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched", savedInLayout: false });
  });

  it("launches once for concurrent calls aimed at different worktrees", async () => {
    // Two agents on one transcript, whichever worktree each was meant for.
    const { deps, invoke } = resumeDeps();
    const runtime = makeRuntime();

    const [first, second] = await Promise.all([
      resumeAgentSessionAsPane(REQUEST, deps, runtime),
      resumeAgentSessionAsPane({ ...REQUEST, worktreeId: "/repo" }, deps, runtime),
    ]);

    expect(spawns(invoke)).toHaveLength(1);
    expect(first).toMatchObject({ status: "launched", worktreeId: WORKTREE.id });
    // To the call aimed elsewhere, that pane was already holding the session.
    expect(second).toEqual({
      status: "existing",
      projectId: PROJECT.id,
      worktreeId: WORKTREE.id,
      terminalId: (first as { terminalId: string }).terminalId,
    });
  });

  it("gives a joiner its own try when the launch it joined was refused for another target", async () => {
    // The first call names a worktree the project lacks; the second names the
    // session's own and launches it.
    const { deps, invoke } = resumeDeps();
    const runtime = makeRuntime();

    const [first, second] = await Promise.all([
      resumeAgentSessionAsPane({ ...REQUEST, worktreeId: "/repo-wt/gone" }, deps, runtime),
      resumeAgentSessionAsPane(REQUEST, deps, runtime),
    ]);

    expect(first).toMatchObject({ status: "refused", reason: "worktree-gone" });
    expect(second).toMatchObject({ status: "launched", worktreeId: WORKTREE.id });
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("launches once for two concurrent calls, and both get that pane", async () => {
    const { deps, invoke } = resumeDeps();
    const runtime = makeRuntime();

    const [first, second] = await Promise.all([
      resumeAgentSessionAsPane(REQUEST, deps, runtime),
      resumeAgentSessionAsPane(REQUEST, deps, runtime),
    ]);

    expect(spawns(invoke)).toHaveLength(1);
    expect(first).toMatchObject({ status: "launched" });
    expect(second).toEqual(first);
  });

  it("asks authorizeSpawn after every read, and spawns nothing when it refuses (#16341)", async () => {
    const { deps, invoke, store } = resumeDeps();
    const order: string[] = [];
    const getProjectState = deps.getProjectState;
    deps.getProjectState = async (projectId) => {
      const state = await getProjectState(projectId);
      await new Promise((resolve) => setImmediate(resolve));
      order.push("layout read");
      return state;
    };
    const authorizeSpawn = vi.fn(() => {
      order.push("asked");
      return "studio-02 has control of this project.";
    });

    const result = await resumeAgentSessionAsPane(
      { ...REQUEST, authorizeSpawn },
      deps,
      makeRuntime()
    );

    // The first holder scan reads the layout, then the panel count; the last
    // holder scan's read comes right before the question.
    expect(order).toEqual(["layout read", "layout read", "layout read", "asked"]);
    expect(authorizeSpawn).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: "refused",
      reason: "not-authorized",
      message: "studio-02 has control of this project.",
    });
    expect(spawns(invoke)).toHaveLength(0);
    expect(store.read()?.terminals ?? []).toHaveLength(0);
  });

  it("asks only the call that launches, never one that joins it (#16341)", async () => {
    const { deps, invoke } = resumeDeps();
    const runtime = makeRuntime();
    const first = vi.fn(() => null);
    const second = vi.fn(() => "never asked");

    const [launched, joined] = await Promise.all([
      resumeAgentSessionAsPane({ ...REQUEST, authorizeSpawn: first }, deps, runtime),
      resumeAgentSessionAsPane({ ...REQUEST, authorizeSpawn: second }, deps, runtime),
    ]);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(launched).toMatchObject({ status: "launched" });
    expect(joined).toEqual(launched);
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("launches for a joiner when only the first caller was refused (#16341)", async () => {
    const { deps, invoke } = resumeDeps();
    const runtime = makeRuntime();
    const second = vi.fn(() => null);

    const [refusedFirst, launched] = await Promise.all([
      resumeAgentSessionAsPane(
        { ...REQUEST, authorizeSpawn: () => "not this caller" },
        deps,
        runtime
      ),
      resumeAgentSessionAsPane({ ...REQUEST, authorizeSpawn: second }, deps, runtime),
    ]);

    expect(refusedFirst).toMatchObject({ status: "refused", reason: "not-authorized" });
    expect(launched).toMatchObject({ status: "launched" });
    expect(second).toHaveBeenCalledTimes(1);
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("launches again after an earlier call for the session threw", async () => {
    const { deps, invoke } = resumeDeps();
    const getCliDetail = deps.agents.getCliDetail;
    deps.agents.getCliDetail = () => {
      throw new Error("probe crashed");
    };
    await expect(resumeAgentSessionAsPane(REQUEST, deps, makeRuntime())).rejects.toThrow(
      "probe crashed"
    );
    deps.agents.getCliDetail = getCliDetail;
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched" });
    expect(spawns(invoke)).toHaveLength(1);
  });

  it("launches again once an earlier call for the session has settled", async () => {
    const { deps, invoke } = resumeDeps();
    const failing = makeRuntime({ isDirectory: vi.fn(async () => false) });
    await expect(resumeAgentSessionAsPane(REQUEST, deps, failing)).resolves.toMatchObject({
      status: "refused",
      reason: "worktree-gone",
    });
    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());
    expect(result).toMatchObject({ status: "launched" });
    expect(spawns(invoke)).toHaveLength(1);
  });
});

describe("resumeAgentSessionAsPane on what the session launched on (#18191)", () => {
  const WORK = { id: "work", name: "Work", configDir: "/Users/me/.claude-work" };
  const PERSONAL = { id: "personal", name: "Personal", configDir: "/Users/me/.claude-personal" };
  const ZAI = {
    id: "zai",
    name: "Z.ai",
    color: "#7c3aed",
    env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic", SHARED: "preset" },
    dangerousMode: "on" as const,
  };

  function claudeSettings(entry: Record<string, unknown>): AgentSettings {
    return { agents: { claude: entry }, globalSkipPermissions: false } as AgentSettings;
  }

  it("reopens the conversation on the account it launched on, its folder read from the settings", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [record({ agentAccountId: "work" })],
      // The agent's default is another account now; the session's own wins.
      settings: claudeSettings({ accounts: [PERSONAL, WORK], accountId: "personal" }),
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "launched" });
    const [payload] = spawns(invoke);
    expect(payload!.command).toContain(`--resume ${SESSION}`);
    expect(payload!.exactResume).toBe(true);
    expect((payload!.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe(WORK.configDir);
    // Named on the spawn, so the session this pane captures names it again.
    expect(payload!.agentAccountId).toBe("work");
    const saved = savedPane(store.read(), payload!.id);
    expect(saved?.agentAccountId).toBe("work");
    // The folder a restart puts the pane back on.
    expect(saved?.env?.CLAUDE_CONFIG_DIR).toBe(WORK.configDir);
  });

  it("keeps a session that named no account on the default login, whatever the agent's default is now", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [record()],
      settings: claudeSettings({ accounts: [PERSONAL], accountId: "personal" }),
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "launched" });
    const [payload] = spawns(invoke);
    expect((payload!.env as Record<string, string> | undefined)?.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(payload!.agentAccountId).toBeUndefined();
    expect(savedPane(store.read(), payload!.id)?.agentAccountId).toBeUndefined();
  });

  it("resumes on the preset it launched on, with the preset's env and permission mode", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [
        record({
          agentPresetId: "zai",
          agentLaunchFlags: ["--model", "opus", "--dangerously-skip-permissions"],
        }),
      ],
      // Skip-all is off for the agent; the preset turns it on.
      settings: claudeSettings({
        customPresets: [ZAI],
        globalEnv: { SHARED: "agent", AGENT_ONLY: "1" },
      }),
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "launched" });
    const [payload] = spawns(invoke);
    const env = payload!.env as Record<string, string>;
    expect(env.ANTHROPIC_BASE_URL).toBe(ZAI.env.ANTHROPIC_BASE_URL);
    // The agent's own env under the preset's, as a launch layers them.
    expect(env.AGENT_ONLY).toBe("1");
    expect(env.SHARED).toBe("preset");
    expect(payload!.command).toContain("--dangerously-skip-permissions");
    expect(payload!.command).toContain(`--resume ${SESSION}`);
    expect(payload).toMatchObject({
      agentPresetId: "zai",
      agentPresetColor: ZAI.color,
      originalAgentPresetId: "zai",
    });
    const saved = savedPane(store.read(), payload!.id);
    expect(saved).toMatchObject({ agentPresetId: "zai", agentPresetColor: ZAI.color });
    expect(saved?.env?.ANTHROPIC_BASE_URL).toBe(ZAI.env.ANTHROPIC_BASE_URL);
  });

  it("puts the account's folder over a preset that sets the same variable", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [record({ agentPresetId: "zai", agentAccountId: "work" })],
      settings: claudeSettings({
        accounts: [WORK],
        customPresets: [
          {
            ...ZAI,
            env: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-preset", ANTHROPIC_BASE_URL: "https://z" },
          },
        ],
      }),
    });

    await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    const [payload] = spawns(invoke);
    expect((payload!.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe(WORK.configDir);
    // Only the account's own variable gives way; the rest of the preset's env stays.
    expect((payload!.env as Record<string, string>).ANTHROPIC_BASE_URL).toBe("https://z");
    expect(payload).toMatchObject({ agentPresetId: "zai", agentAccountId: "work" });
  });

  it("refuses a session whose account is no longer saved, rather than resuming on the default", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [record({ agentAccountId: "work" })],
      settings: claudeSettings({ accounts: [PERSONAL] }),
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "refused", reason: "missing-account" });
    expect((result as { message: string }).message).toContain('"work"');
    expect(spawns(invoke)).toEqual([]);
    expect(store.read()?.terminals ?? []).toEqual([]);
  });

  it("refuses a session whose preset is no longer saved, rather than resuming without it", async () => {
    const { deps, invoke, store } = resumeDeps({
      sessions: [record({ agentPresetId: "zai" })],
      settings: claudeSettings({ customPresets: [] }),
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "refused", reason: "missing-preset" });
    expect((result as { message: string }).message).toContain('"zai"');
    expect(spawns(invoke)).toEqual([]);
    expect(store.read()?.terminals ?? []).toEqual([]);
  });

  it.each([
    ["the account", { agentAccountId: "work" }],
    ["the preset", { agentPresetId: "zai" }],
  ])("refuses when the settings that would name %s can't be read", async (_label, ids) => {
    const { deps, invoke } = resumeDeps({ sessions: [record(ids)] });
    deps.agents.getSettings = async () => {
      throw new Error("store unreadable");
    };

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "refused", reason: "settings-unavailable" });
    expect(spawns(invoke)).toEqual([]);
  });

  it("keeps a preset's Skip all off on resume, whatever the agent's own setting", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [
        record({ agentPresetId: "careful", agentLaunchFlags: ["--dangerously-skip-permissions"] }),
      ],
      settings: {
        agents: {
          claude: { customPresets: [{ id: "careful", name: "Careful", dangerousMode: "off" }] },
        },
        globalSkipPermissions: true,
      } as AgentSettings,
    });

    await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    const [payload] = spawns(invoke);
    expect(payload!.command).not.toContain("--dangerously-skip-permissions");
    expect(payload!.agentPresetId).toBe("careful");
  });

  it("names both when the session's account and preset are gone", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [record({ agentAccountId: "work", agentPresetId: "zai" })],
      settings: claudeSettings({ accounts: [PERSONAL], customPresets: [] }),
    });

    const result = await resumeAgentSessionAsPane(REQUEST, deps, makeRuntime());

    expect(result).toMatchObject({ status: "refused", reason: "missing-account" });
    const { message } = result as { message: string };
    expect(message).toContain('"work"');
    expect(message).toContain('"zai"');
    expect(spawns(invoke)).toEqual([]);
  });

  it("refuses rather than throws on a saved preset list it can't read", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [record({ agentPresetId: "zai" })],
      settings: claudeSettings({ customPresets: [null, ZAI] }),
    });

    await expect(resumeAgentSessionAsPane(REQUEST, deps, makeRuntime())).resolves.toMatchObject({
      status: "refused",
      reason: "settings-unavailable",
    });
    expect(spawns(invoke)).toEqual([]);
  });

  it("answers an abandoned call as cancelled, not with the launch's own refusal", async () => {
    const { deps, invoke } = resumeDeps({
      sessions: [record({ agentAccountId: "work" })],
      settings: claudeSettings({ accounts: [PERSONAL] }),
    });
    const controller = new AbortController();
    const runtime = makeRuntime({
      isDirectory: vi.fn(async () => {
        controller.abort();
        return true;
      }),
    });

    await expect(
      resumeAgentSessionAsPane({ ...REQUEST, signal: controller.signal }, deps, runtime)
    ).resolves.toMatchObject({ status: "refused", reason: "cancelled" });
    expect(spawns(invoke)).toEqual([]);
  });

  it("refuses a repository-ranked id a skipped repository file might hold, rather than a lower source's", async () => {
    const CCR_TEAM = {
      id: "ccr-team",
      name: "Team route",
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3456" },
    };
    const make = (skipped: boolean) => {
      const made = resumeDeps({
        sessions: [record({ agentPresetId: "ccr-team" })],
        settings: claudeSettings({}),
      });
      made.deps.agents.getCcrPresets = async () => [CCR_TEAM];
      // The repository's file for that id couldn't be read; the read still resolves.
      made.deps.agents.getProjectPresets = async (_path, options) => {
        if (skipped) options?.onUnreadable?.("claude");
        return {};
      };
      return made;
    };

    const skipped = make(true);
    await expect(
      resumeAgentSessionAsPane(REQUEST, skipped.deps, makeRuntime())
    ).resolves.toMatchObject({ status: "refused", reason: "settings-unavailable" });
    expect(spawns(skipped.invoke)).toEqual([]);

    // Read whole, the route is the preset, as a launch takes it.
    const whole = make(false);
    await expect(
      resumeAgentSessionAsPane(REQUEST, whole.deps, makeRuntime())
    ).resolves.toMatchObject({ status: "launched" });
    const [payload] = spawns(whole.invoke);
    expect(payload).toMatchObject({ agentPresetId: "ccr-team" });
    expect((payload!.env as Record<string, string>).ANTHROPIC_BASE_URL).toBe(
      CCR_TEAM.env.ANTHROPIC_BASE_URL
    );
  });

  it.each([
    [
      "a repository copy the merge throws away",
      { customPresets: [] },
      [{ id: "ccr-team", name: "   " }],
    ],
    ["a user copy the merge throws away", { customPresets: [{ id: "ccr-team", name: "" }] }, []],
    ["a saved preset list that isn't one", { customPresets: { "ccr-team": {} } }, []],
  ])("refuses a route's copy of an id behind %s", async (_label, entry, repository) => {
    const made = resumeDeps({
      sessions: [record({ agentPresetId: "ccr-team" })],
      settings: claudeSettings(entry),
    });
    made.deps.agents.getCcrPresets = async () => [
      { id: "ccr-team", name: "Team route", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3456" } },
    ];
    made.deps.agents.getProjectPresets = async () => ({ claude: repository });

    await expect(
      resumeAgentSessionAsPane(REQUEST, made.deps, makeRuntime())
    ).resolves.toMatchObject({ status: "refused", reason: "settings-unavailable" });
    expect(spawns(made.invoke)).toEqual([]);
  });

  it("confirms no repository copy of an id while another of the repository's files was skipped", async () => {
    const TEAM = { id: "team", name: "Team", env: { ANTHROPIC_BASE_URL: "https://team" } };
    const make = (skipped: boolean) => {
      const made = resumeDeps({
        sessions: [record({ agentPresetId: "team" })],
        settings: claudeSettings({}),
      });
      // The skipped file may be the copy of `team` that ranked first.
      made.deps.agents.getProjectPresets = async (_path, options) => {
        if (skipped) options?.onUnreadable?.("claude");
        return { claude: [TEAM] };
      };
      return made;
    };

    const skipped = make(true);
    await expect(
      resumeAgentSessionAsPane(REQUEST, skipped.deps, makeRuntime())
    ).resolves.toMatchObject({ status: "refused", reason: "settings-unavailable" });
    expect(spawns(skipped.invoke)).toEqual([]);

    const whole = make(false);
    await expect(
      resumeAgentSessionAsPane(REQUEST, whole.deps, makeRuntime())
    ).resolves.toMatchObject({ status: "launched" });
    expect(spawns(whole.invoke)[0]).toMatchObject({ agentPresetId: "team" });
  });

  it("refuses a preset a repository's unread presets might hold, and resumes one the user's own settings hold", async () => {
    const unread = resumeDeps({
      sessions: [record({ agentPresetId: "team" })],
      settings: claudeSettings({ customPresets: [ZAI] }),
    });
    unread.deps.agents.getProjectPresets = async () => {
      throw new Error("repo unreadable");
    };
    await expect(
      resumeAgentSessionAsPane(REQUEST, unread.deps, makeRuntime())
    ).resolves.toMatchObject({ status: "refused", reason: "settings-unavailable" });
    expect(spawns(unread.invoke)).toEqual([]);

    // A user preset outranks every repository preset, so nothing unread can shadow it.
    const own = resumeDeps({
      sessions: [record({ agentPresetId: "zai" })],
      settings: claudeSettings({ customPresets: [ZAI] }),
    });
    own.deps.agents.getProjectPresets = async () => {
      throw new Error("repo unreadable");
    };
    await expect(resumeAgentSessionAsPane(REQUEST, own.deps, makeRuntime())).resolves.toMatchObject(
      { status: "launched" }
    );
    expect(spawns(own.invoke)[0]).toMatchObject({ agentPresetId: "zai" });
  });
});
