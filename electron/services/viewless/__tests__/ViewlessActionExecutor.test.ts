import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../ipc/channels.js";
import { MAX_ECHOED_COMMAND_CHARS } from "../../../../shared/utils/terminalSendCommandResult.js";
import {
  executeViewlessAction,
  hasViewlessImplementation,
  type ViewlessApprovalAsk,
  type ViewlessDeps,
  type ViewlessPtyReader,
  type ViewlessWorkspaceHosts,
} from "../ViewlessActionExecutor.js";
import type { SubmoduleDeleteRisk } from "../../../../shared/types/submodule.js";
import {
  makeDeps,
  makeHosts,
  makePty,
  makeStateStore,
  makeWorktree,
  PROJECT,
  request,
} from "./viewlessTestDeps.js";

/** What the project's host answers for a delete preview it could read. */
type DeletePreviewRead = NonNullable<
  Awaited<ReturnType<ViewlessWorkspaceHosts["getDeletePreview"]>>
>;

describe("viewless actions", () => {
  it("covers exactly the agent-facing actions", () => {
    expect(hasViewlessImplementation("terminal.new")).toBe(true);
    expect(hasViewlessImplementation("terminal.sendCommand")).toBe(true);
    expect(hasViewlessImplementation("worktree.create")).toBe(true);
    // Opens a palette: inherently a frontend's job.
    expect(hasViewlessImplementation("terminal.sendToAgent")).toBe(false);
    expect(hasViewlessImplementation("terminal.moveToDock")).toBe(false);
  });

  it("covers the loop an orchestrator drives with no window open", () => {
    for (const id of [
      "agent.launch",
      "agent.listAvailable",
      "terminal.list",
      "terminal.getOutput",
      "terminal.getStatus",
      "terminal.close",
      "terminal.interrupt",
      "terminal.sendKeys",
      "worktree.list",
      "worktree.waitUntilReady",
      "worktree.delete",
      "project.getAll",
      "project.detectRunners",
      "worktree.createWithRecipe",
      "forge.getPR",
      "forge.listPRs",
      "forge.getIssue",
      "forge.listIssues",
      "forge.getCIStatus",
      "slashCommands.list",
      "workspace.list",
    ]) {
      expect(hasViewlessImplementation(id)).toBe(true);
    }
  });

  it("refuses an argument that raises a safe action to confirmation, unapproved", async () => {
    const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => makeHosts() });

    const result = await executeViewlessAction(
      request("worktree.create", { worktreeId: "/repo", options: {}, recipeId: "r-1" }),
      deps
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: "CONFIRMATION_REQUIRED", details: { confirmationChannel: "unavailable" } },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("asks the caller's write check before a write, and never before a read", async () => {
    const { deps, invoke } = makeDeps();
    const refusal = new Error("Driven elsewhere");
    const checkWrite = vi.fn((_changed: boolean) => refusal);

    const write = await executeViewlessAction(
      { ...request("terminal.new", {}), checkWrite },
      deps
    ).catch((err: unknown) => err);
    const read = await executeViewlessAction(
      { ...request("project.getAll", undefined), checkWrite },
      deps
    );

    expect(write).toBe(refusal);
    expect(checkWrite).toHaveBeenCalledTimes(1);
    expect(checkWrite).toHaveBeenCalledWith(false);
    expect(read).toMatchObject({ ok: true });
    expect(invoke).not.toHaveBeenCalledWith(PROJECT.id, CHANNELS.TERMINAL_SPAWN, expect.anything());
  });

  describe("a write whose caller's standing is checked (#13501)", () => {
    it("asks again right before each host call, and runs when it still stands", async () => {
      const { deps, invoke } = makeDeps();
      const checkWrite = vi.fn((_changed: boolean): Error | null => null);

      const result = await executeViewlessAction(
        { ...request("terminal.new", {}), checkWrite },
        deps
      );

      expect(result).toMatchObject({ ok: true });
      // Once as it is admitted, and once more right before the spawn.
      expect(checkWrite.mock.calls.map(([changed]) => changed)).toEqual([false, false]);
      expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.TERMINAL_SPAWN, expect.anything());
    });

    it("stops before the change when the standing goes mid-call, whatever the action makes of it", async () => {
      const { deps, invoke } = makeDeps();
      const takenOver = new Error("studio-02 has control of this project on the host");
      let asks = 0;
      const checkWrite = vi.fn(() => (++asks > 1 ? takenOver : null));

      // The spawn helper turns any error from its host call into a spawn
      // failure; the stop must still be the call's answer.
      const err = await executeViewlessAction(
        { ...request("terminal.new", {}), checkWrite },
        deps
      ).catch((caught: unknown) => caught);

      expect(err).toBe(takenOver);
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.TERMINAL_SPAWN,
        expect.anything()
      );
    });

    it("tells a later ask that an earlier host call already changed something", async () => {
      const hosts = makeHosts();
      const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => hosts });
      const stopped = new Error("stopped");
      const checkWrite = vi.fn((changed: boolean) => (changed ? stopped : null));

      const err = await executeViewlessAction(
        {
          ...request("worktree.delete", { worktreeId: "/repo-wt/feature" }, { confirmed: true }),
          checkWrite,
        },
        deps
      ).catch((caught: unknown) => caught);

      // The dev preview stop is a change; the delete after it never runs.
      expect(err).toBe(stopped);
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.WORKTREE_DELETE,
        expect.anything()
      );
    });

    it("keeps a check that throws as the stop, never as a failure to carry on from", async () => {
      const { deps, invoke } = makeDeps();
      const broken = new Error("lease lookup threw");
      let asks = 0;
      const checkWrite = vi.fn(() => {
        if (++asks > 1) throw broken;
        return null;
      });

      const err = await executeViewlessAction(
        { ...request("terminal.new", {}), checkWrite },
        deps
      ).catch((caught: unknown) => caught);

      expect(err).toBe(broken);
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.TERMINAL_SPAWN,
        expect.anything()
      );
    });

    it("holds a layout write that is the call's only change to the same check", async () => {
      // A panel whose process is gone: closing it only edits the saved layout.
      const store = makeStateStore({
        projectId: PROJECT.id,
        sidebarWidth: 350,
        terminals: [{ id: "t-gone", kind: "terminal", title: "Gone", location: "grid" }],
      });
      const { deps } = makeDeps({
        getProjectState: store.getProjectState,
        stateWriter: store,
        getPtyReader: () => makePty(),
      });
      const takenOver = new Error("studio-02 has control");
      let asks = 0;
      const checkWrite = () => (++asks > 1 ? takenOver : null);

      const err = await executeViewlessAction(
        { ...request("terminal.close", { terminalId: "t-gone" }), checkWrite },
        deps
      ).catch((caught: unknown) => caught);

      expect(err).toBe(takenOver);
      expect(store.read()?.terminals.map((t) => t.id)).toEqual(["t-gone"]);
    });

    it("still records a launch that landed, whoever takes the project after it", async () => {
      const { deps, store, invoke } = makeDeps();
      let spawned = false;
      invoke.mockImplementation(async (_projectId, channel, args) => {
        if (channel === CHANNELS.TERMINAL_SPAWN) {
          spawned = true;
          return (args[0] as { id: string }).id;
        }
        return undefined;
      });
      const takenOver = new Error("studio-02 has control");

      const result = await executeViewlessAction(
        { ...request("terminal.new", {}), checkWrite: () => (spawned ? takenOver : null) },
        deps
      );

      expect(result).toMatchObject({ ok: true });
      expect(store.read()?.terminals).toHaveLength(1);
    });
  });

  describe("a Shell plugin's call (#16767)", () => {
    it("refuses a confirm-gated action outright: no approval stands in and nobody is asked", async () => {
      const hosts = makeHosts();
      const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => hosts });
      const requestApproval = vi.fn(async () => ({
        decision: "approved" as const,
        deadline: Date.now() + 60_000,
      }));

      const result = await executeViewlessAction(
        {
          ...request("worktree.delete", { worktreeId: "/repo-wt/feature" }, { confirmed: true }),
          source: "plugin",
          requestApproval,
        },
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "CONFIRMATION_REQUIRED" } });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(hosts.getDeletePreview).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.WORKTREE_DELETE,
        expect.anything()
      );
    });

    it("holds it to a plugin's tiers: a shell with a command is refused, a plain one opens", async () => {
      const { deps, invoke } = makeDeps();

      const withCommand = await executeViewlessAction(
        { ...request("terminal.new", { command: "make deploy" }), source: "plugin" },
        deps
      );
      expect(withCommand).toMatchObject({ ok: false, error: { code: "CONFIRMATION_REQUIRED" } });
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.TERMINAL_SPAWN,
        expect.anything()
      );

      const plain = await executeViewlessAction(
        { ...request("terminal.new", {}), source: "plugin" },
        deps
      );
      expect(plain).toMatchObject({ ok: true });
    });

    it("refuses a launch a plugin configures, which an agent's call may make", async () => {
      const { deps, invoke } = makeDeps();
      const configured = request("agent.launch", { agentId: "claude", env: { DEBUG: "1" } });

      const result = await executeViewlessAction({ ...configured, source: "plugin" }, deps);

      expect(result).toMatchObject({ ok: false, error: { code: "CONFIRMATION_REQUIRED" } });
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.TERMINAL_SPAWN,
        expect.anything()
      );
    });

    it("reads status for it but never terminal text", async () => {
      const readTerminalStatus = vi.fn(async () => ({
        terminals: [
          {
            terminalId: "t-1",
            submission: { token: "s-1", phase: "submitted", output: "secret text" },
          },
        ],
        source: "pty",
        unavailableFields: [],
      }));
      const { deps } = makeDeps({ readTerminalStatus } as never);

      const withOutput = await executeViewlessAction(
        {
          ...request("terminal.getStatus", { terminalIds: ["t-1"], includeOutput: true }),
          source: "plugin",
        },
        deps
      );
      expect(withOutput).toMatchObject({ ok: false, error: { code: "RESTRICTED" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();

      const status = await executeViewlessAction(
        {
          ...request("terminal.getStatus", { terminalIds: ["t-1"], submissionToken: "s-1" }),
          source: "plugin",
        },
        deps
      );
      expect(status).toMatchObject({
        ok: true,
        result: { terminals: [{ terminalId: "t-1", submission: { token: "s-1" } }] },
      });
      expect(JSON.stringify(status)).not.toContain("secret text");

      // An agent's read keeps the captured output.
      const agentRead = await executeViewlessAction(
        request("terminal.getStatus", { terminalIds: ["t-1"], submissionToken: "s-1" }),
        deps
      );
      expect(JSON.stringify(agentRead)).toContain("secret text");
    });
  });

  describe("a confirm-gated call put to someone else (#13501)", () => {
    const deleteArgs = { worktreeId: "/repo-wt/feature" };

    function setup() {
      const hosts = makeHosts();
      const made = makeDeps(
        { getWorkspaceHosts: () => hosts },
        {
          worktrees: [
            makeWorktree(),
            makeWorktree({
              id: "/repo-wt/feature",
              worktreeId: "/repo-wt/feature",
              path: "/repo-wt/feature",
              name: "feature",
              branch: "feature/thing",
              isMainWorktree: false,
            }),
          ],
        }
      );
      return { ...made, hosts };
    }

    it("asks with the host's own preview of exactly the call, and runs it once approved", async () => {
      const { deps, invoke } = setup();
      const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
        decision: "approved" as const,
        deadline: Date.now() + 60_000,
      }));

      const result = await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        deps
      );

      expect(result).toMatchObject({ ok: true });
      expect(requestApproval).toHaveBeenCalledWith({
        actionId: "worktree.delete",
        args: deleteArgs,
        subject: "feature/thing",
        lines: ["No uncommitted changes."],
      });
      expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.WORKTREE_DELETE, [
        { worktreeId: "/repo-wt/feature", force: undefined, deleteBranch: undefined },
      ]);
    });

    it("answers a decline or a missed dialog the way a view's dialog does, and deletes nothing", async () => {
      for (const [decision, code] of [
        ["rejected", "USER_REJECTED"],
        ["timeout", "CONFIRMATION_TIMEOUT"],
      ] as const) {
        const { deps, invoke } = setup();
        const result = await executeViewlessAction(
          {
            ...request("worktree.delete", deleteArgs),
            requestApproval: async () => ({ decision }),
          },
          deps
        );
        expect(result).toMatchObject({ ok: false, error: { code } });
        expect(invoke).not.toHaveBeenCalledWith(
          PROJECT.id,
          CHANNELS.WORKTREE_DELETE,
          expect.anything()
        );
      }
    });

    it("keeps the plain refusal when nobody could be asked", async () => {
      const { deps, invoke } = setup();
      const result = await executeViewlessAction(
        {
          ...request("worktree.delete", deleteArgs),
          requestApproval: async () => ({ decision: "unavailable" as const }),
        },
        deps
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: "CONFIRMATION_REQUIRED", details: { confirmationChannel: "unavailable" } },
      });
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.WORKTREE_DELETE,
        expect.anything()
      );
    });

    it("never asks about a call that couldn't run anyway", async () => {
      const { deps, hosts } = setup();
      const requestApproval = vi.fn(async () => ({
        decision: "approved" as const,
        deadline: Date.now() + 60_000,
      }));

      const forced = await executeViewlessAction(
        { ...request("worktree.delete", { ...deleteArgs, force: true }), requestApproval },
        deps
      );
      hosts.isWorktreeOwnedByProject.mockResolvedValueOnce(false);
      const foreign = await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        deps
      );

      expect(forced).toMatchObject({ ok: false, error: { code: "CONFIRMATION_REQUIRED" } });
      expect(foreign).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      expect(requestApproval).not.toHaveBeenCalled();
    });

    it("refuses a change the approval no longer covers once its deadline passes", async () => {
      const { deps, invoke } = setup();
      const result = await executeViewlessAction(
        {
          ...request("worktree.delete", deleteArgs),
          requestApproval: async () => ({
            decision: "approved" as const,
            deadline: Date.now() - 1,
          }),
        },
        deps
      );
      expect(result).toMatchObject({ ok: false, error: { code: "CONFIRMATION_TIMEOUT" } });
      expect(invoke).not.toHaveBeenCalledWith(
        PROJECT.id,
        CHANNELS.WORKTREE_DELETE,
        expect.anything()
      );
    });

    // #16436: the view this is asked in has only the lines, so it can't hold
    // approval back the way its own confirm does. A delete the host would
    // throw on is refused here instead, before anyone is asked.
    it("refuses, without asking, a delete the host would refuse outright", async () => {
      const clean = {
        worktreeId: "/repo-wt/feature",
        rootPath: "/repo-wt/feature",
        changedFileCount: 0,
        changes: [],
      };
      const risk: SubmoduleDeleteRisk = {
        entries: [],
        dirtyFiles: [],
        untrackedFiles: [],
        atRiskCommits: [],
        requiresMechanicalForce: false,
        incomplete: false,
      };
      const seen = [{ oid: "a1b2c3d4e5f6", subject: "Vendored fix" }];
      const reads: [DeletePreviewRead, RegExp][] = [
        [
          { changes: clean, risk: { ...risk, atRiskCommits: seen }, teardown: null },
          /1 submodule commit \(a1b2c3d4 Vendored fix\) is on no remote/,
        ],
        // The parent status failed, but the inventory finished and saw them.
        [
          { changes: "unreadable", risk: { ...risk, atRiskCommits: seen }, teardown: null },
          /on no remote/,
        ],
        // The parent status failed and the walk stopped short, but it saw them.
        [
          {
            changes: "unreadable",
            risk: { ...risk, incomplete: true, atRiskCommits: seen },
            teardown: null,
          },
          /at least 1 submodule commit .* are on no remote/,
        ],
        [
          { changes: clean, risk: { ...risk, incomplete: true }, teardown: null },
          /couldn't be fully checked/,
        ],
        [{ changes: clean, risk: "unreadable", teardown: null }, /couldn't be fully checked/],
      ];
      for (const [read, message] of reads) {
        const { deps, hosts, invoke } = setup();
        hosts.getDeletePreview.mockResolvedValueOnce(read);
        const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
          decision: "approved" as const,
          deadline: Date.now() + 60_000,
        }));

        const result = await executeViewlessAction(
          { ...request("worktree.delete", deleteArgs), requestApproval },
          deps
        );

        expect(requestApproval).not.toHaveBeenCalled();
        expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
        const refused = result?.ok === false ? result.error.message : "";
        expect(refused).toMatch(message);
        expect(refused).toContain("Nothing was deleted.");
        expect(invoke).not.toHaveBeenCalledWith(
          PROJECT.id,
          CHANNELS.WORKTREE_DELETE,
          expect.anything()
        );
      }
    });

    it("still asks when the parent status failed and the inventory saw nothing to refuse on", async () => {
      // The host re-reads both for itself and may proceed, as a view's own
      // confirm treats the same states: a completed inventory that found
      // nothing, and one that stopped short without seeing any commits.
      for (const incomplete of [false, true]) {
        const { deps, hosts } = setup();
        hosts.getDeletePreview.mockResolvedValueOnce({
          changes: "unreadable",
          risk: {
            entries: [],
            dirtyFiles: [],
            untrackedFiles: [],
            atRiskCommits: [],
            requiresMechanicalForce: false,
            incomplete,
          },
          teardown: null,
        });
        const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
          decision: "rejected" as const,
        }));

        await executeViewlessAction(
          { ...request("worktree.delete", deleteArgs), requestApproval },
          deps
        );

        expect(requestApproval).toHaveBeenCalledTimes(1);
        const [ask] = requestApproval.mock.calls[0]!;
        expect(ask.lines[0]).toMatch(/Could not verify current changes/);
      }
    });

    it("says when the host couldn't read what the delete would discard", async () => {
      const { deps, hosts } = setup();
      hosts.getDeletePreview.mockRejectedValueOnce(new Error("host gone"));
      const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
        decision: "rejected" as const,
      }));

      await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        deps
      );

      const [ask] = requestApproval.mock.calls[0]!;
      expect(ask.lines[0]).toMatch(/Could not verify current changes/);
      expect(ask.lines.some((line) => /teardown may also run/.test(line))).toBe(true);
    });

    it("states every untracked file the status read counted, listed or not (#15559)", async () => {
      const { deps, hosts } = setup();
      const root = "/repo-wt/feature";
      const listed = Array.from({ length: 200 }, (_, i) => ({
        path: `${root}/out/f${String(i).padStart(3, "0")}.txt`,
        status: "untracked" as const,
        insertions: null,
        deletions: null,
      }));
      hosts.getDeletePreview.mockResolvedValueOnce({
        changes: {
          worktreeId: root,
          rootPath: root,
          changedFileCount: 205,
          omittedUntrackedCount: 5,
          changes: listed,
        },
        risk: {
          entries: [],
          dirtyFiles: [],
          untrackedFiles: [],
          atRiskCommits: [],
          requiresMechanicalForce: false,
          incomplete: false,
        },
        teardown: null,
      });
      const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
        decision: "rejected" as const,
      }));

      await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        deps
      );

      const [ask] = requestApproval.mock.calls[0]!;
      expect(ask.lines[0]).toBe("205 untracked files:");
      // 200 listed + 5 counted, 12 shown.
      expect(ask.lines).toContain("  …and 193 more");
    });

    it("puts the plugins' notes to the person alongside the host's preview (#13805)", async () => {
      const { deps, hosts } = setup();
      const collectWorktreeDeleteNotes = vi.fn(async () => [
        {
          pluginId: "acme.sync",
          pluginName: "Acme Sync",
          answer: {
            status: "answered" as const,
            notes: [{ severity: "info" as const, text: "Last synced an hour ago" }],
          },
        },
        {
          pluginId: "acme.deploy",
          pluginName: "Acme Deploy",
          answer: { status: "no-answer" as const },
        },
      ]);
      const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
        decision: "rejected" as const,
      }));

      await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        { ...deps, collectWorktreeDeleteNotes }
      );

      expect(collectWorktreeDeleteNotes).toHaveBeenCalledWith(PROJECT.id, "/repo-wt/feature");
      const [ask] = requestApproval.mock.calls[0]!;
      expect(ask.lines).toEqual([
        "No uncommitted changes.",
        "Acme Sync: Last synced an hour ago",
        "Acme Deploy didn't answer.",
      ]);

      // A foreign worktree is refused before any plugin is told about it.
      collectWorktreeDeleteNotes.mockClear();
      hosts.isWorktreeOwnedByProject.mockResolvedValueOnce(false);
      await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        { ...deps, collectWorktreeDeleteNotes }
      );
      expect(collectWorktreeDeleteNotes).not.toHaveBeenCalled();
    });

    it("still asks when the notes can't be collected", async () => {
      const { deps } = setup();
      const requestApproval = vi.fn(async (_ask: ViewlessApprovalAsk) => ({
        decision: "rejected" as const,
      }));
      await executeViewlessAction(
        { ...request("worktree.delete", deleteArgs), requestApproval },
        { ...deps, collectWorktreeDeleteNotes: async () => Promise.reject(new Error("down")) }
      );
      expect(requestApproval.mock.calls[0]![0].lines).toEqual(["No uncommitted changes."]);
    });
  });

  it("answers null for a workspace that is not a registered project", async () => {
    const { deps, invoke } = makeDeps();
    const result = await executeViewlessAction(
      { ...request("terminal.new", {}), workspaceId: "scratch-9" },
      deps
    );
    expect(result).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  describe("terminal.new", () => {
    it("spawns a PTY through the host's spawn handler and records it for the next hydrate", async () => {
      const { deps, store, invoke } = makeDeps();

      const result = await executeViewlessAction(request("terminal.new", undefined), deps);

      expect(result?.ok).toBe(true);
      const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
      expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.TERMINAL_SPAWN, [
        expect.objectContaining({
          id: terminalId,
          kind: "terminal",
          projectId: PROJECT.id,
          cwd: "/repo",
          cols: 80,
          rows: 24,
        }),
      ]);
      // No configured variables: the spawn keeps the process environment.
      expect(invoke.mock.calls[0][2][0]).not.toHaveProperty("env");
      // What an attaching frontend reads back.
      const hydrated = await deps.getProjectState(PROJECT.id);
      expect(hydrated?.terminals).toEqual([
        expect.objectContaining({
          id: terminalId,
          kind: "terminal",
          location: "grid",
          cwd: "/repo",
          spawnedBy: "mcp",
        }),
      ]);
      expect(store.read()?.projectId).toBe(PROJECT.id);
    });

    it("launches with the global and project environment, as a window's launch does", async () => {
      const { deps, invoke } = makeDeps({
        getLaunchEnvLayers: async () => ({
          global: { PATH_EXTRA: "/g", SHARED: "global" },
          project: { SHARED: "project" },
        }),
      });

      await executeViewlessAction(request("terminal.new", {}), deps);

      expect(invoke.mock.calls[0][2][0]).toMatchObject({
        env: { PATH_EXTRA: "/g", SHARED: "project" },
      });
    });

    it("still launches when the environment cannot be read", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { deps, invoke } = makeDeps({
        getLaunchEnvLayers: () => Promise.reject(new Error("settings unreadable")),
      });

      const result = await executeViewlessAction(request("terminal.new", {}), deps);

      expect(result?.ok).toBe(true);
      expect(invoke.mock.calls[0][2][0]).not.toHaveProperty("env");
    });

    it("stamps provenance from the dispatching session, never the caller's claim", async () => {
      const { deps, store } = makeDeps();

      await executeViewlessAction(
        {
          ...request("terminal.new", { spawnedBy: "assistant" }),
          sessionOrigin: "external" as const,
        },
        deps
      );
      await executeViewlessAction(
        { ...request("terminal.new", {}), sessionOrigin: "help" as const },
        deps
      );

      expect(store.read()?.terminals.map((t) => t.spawnedBy)).toEqual(["mcp", "assistant"]);
    });

    it("opens in the pane's own worktree, then the project's active one", async () => {
      const store = makeStateStore({
        projectId: PROJECT.id,
        sidebarWidth: 300,
        terminals: [],
        activeWorktreeId: "/repo-wt/active",
      });
      const { deps, invoke } = makeDeps({
        getProjectState: store.getProjectState,
        stateWriter: store,
      });

      await executeViewlessAction(request("terminal.new", {}), deps);
      expect(invoke.mock.calls[0][2][0]).toMatchObject({
        cwd: "/repo-wt/active",
        worktreeId: "/repo-wt/active",
      });

      await executeViewlessAction(
        {
          ...request("terminal.new", {}),
          context: {
            projectId: PROJECT.id,
            activeWorktreeId: "/repo-wt/pane",
            activeWorktreePath: "/repo-wt/pane",
          },
        },
        deps
      );
      expect(invoke.mock.calls[1][2][0]).toMatchObject({
        cwd: "/repo-wt/pane",
        worktreeId: "/repo-wt/pane",
      });
      // Both land in the persisted layout, in order, without replacing the
      // sidebar width a renderer saved.
      expect(store.read()?.terminals).toHaveLength(2);
      expect(store.read()?.sidebarWidth).toBe(300);
    });

    it("ignores a context that describes another project", async () => {
      const { deps, invoke } = makeDeps();
      await executeViewlessAction(
        {
          ...request("terminal.new", {}),
          context: { projectId: "other", activeWorktreePath: "/elsewhere" },
        },
        deps
      );
      expect(invoke.mock.calls[0][2][0]).toMatchObject({ cwd: "/repo" });
    });

    it("refuses a command or cwd without an approval, since nobody can be asked", async () => {
      const { deps, invoke } = makeDeps();

      const result = await executeViewlessAction(
        request("terminal.new", { command: "npm test" }),
        deps
      );

      expect(result).toMatchObject({
        ok: false,
        error: { code: "CONFIRMATION_REQUIRED", details: { confirmationChannel: "unavailable" } },
      });
      expect(invoke).not.toHaveBeenCalled();
    });

    it("runs an approved command, and leaves it off the persisted snapshot", async () => {
      const { deps, store, invoke } = makeDeps();

      const result = await executeViewlessAction(
        request("terminal.new", { command: "npm test", cwd: "/repo/pkg" }, { confirmed: true }),
        deps
      );

      expect(result?.ok).toBe(true);
      expect(invoke.mock.calls[0][2][0]).toMatchObject({ command: "npm test", cwd: "/repo/pkg" });
      expect(store.read()?.terminals[0]).not.toHaveProperty("command");
    });

    it("reports a spawn the host refused, and records nothing", async () => {
      const { deps, store } = makeDeps({
        invoke: vi.fn().mockRejectedValue(new Error("rate limited")) as ViewlessDeps["invoke"],
      });

      const result = await executeViewlessAction(request("terminal.new", {}), deps);

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(store.read()).toBeNull();
    });

    it("still reports the terminal when recording it fails", async () => {
      const { deps } = makeDeps({
        stateWriter: {
          enqueueProjectStateUpdate: vi.fn().mockRejectedValue(new Error("disk full")),
        },
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const result = await executeViewlessAction(request("terminal.new", {}), deps);

      expect(result?.ok).toBe(true);
      warn.mockRestore();
    });
  });

  describe("terminal.sendCommand", () => {
    let pty: ViewlessPtyReader & {
      getTerminalProjectId: ReturnType<typeof vi.fn>;
      getTerminalAsync: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      pty = {
        getTerminalProjectId: vi.fn(() => PROJECT.id),
        getTerminalAsync: vi.fn(async () => ({ kind: "terminal", hasPty: true })),
        getAllTerminalsAsync: vi.fn(async () => []),
        getTerminalsForProjectAsync: vi.fn(async () => []),
        getSerializedStateAsync: vi.fn(async () => null),
      };
    });

    it("submits through the host's submit handler with no view", async () => {
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });
      const inputWriter = { source: "assistant", principal: "abc" } as const;

      const result = await executeViewlessAction(
        {
          ...request("terminal.sendCommand", { terminalId: "t-1", command: "ls" }),
          inputWriter,
        },
        deps
      );

      expect(result?.ok).toBe(true);
      const receipt = (result as { result: { submissionToken: string; sent: boolean } }).result;
      expect(receipt.sent).toBe(true);
      expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.TERMINAL_SUBMIT, [
        "t-1",
        "ls",
        receipt.submissionToken,
        undefined,
        undefined,
        "no-choice-dialog",
        inputWriter,
      ]);
    });

    it("reports the host refusing a send into a choice dialog under its own code (#16209)", async () => {
      const refusal = Object.assign(new Error("Nothing was sent."), {
        code: "TERMINAL_CHOICE_DIALOG",
      });
      const { deps } = makeDeps({
        getPtyReader: () => pty,
        invoke: vi.fn().mockRejectedValue(refusal) as ViewlessDeps["invoke"],
      });

      const result = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "ls" }),
        deps
      );

      expect(result).toMatchObject({
        ok: false,
        error: { code: "TERMINAL_CHOICE_DIALOG", message: "Nothing was sent." },
      });
    });

    it("bounds the echoed command exactly as the renderer does", async () => {
      const { deps } = makeDeps({ getPtyReader: () => pty });
      const command = "x".repeat(MAX_ECHOED_COMMAND_CHARS + 50);

      const result = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command }),
        deps
      );

      expect((result as { result: { command: string } }).result.command).toHaveLength(
        MAX_ECHOED_COMMAND_CHARS
      );
    });

    it("treats another project's terminal as one that does not exist", async () => {
      pty.getTerminalProjectId.mockReturnValue("other-project");
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

      const result = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "ls" }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { message: "Terminal not found" } });
      expect(pty.getTerminalAsync).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    });

    it("refuses a handback to a plain shell", async () => {
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

      const result = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "ls", handback: true }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      expect(invoke).not.toHaveBeenCalled();
    });

    it("asks an agent pane for a handback with a fresh code", async () => {
      pty.getTerminalAsync.mockResolvedValue({
        kind: "terminal",
        hasPty: true,
        detectedAgentId: "claude",
      });
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

      const result = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "go", handback: true }),
        deps
      );

      expect(result?.ok).toBe(true);
      const [, , submitArgs] = invoke.mock.calls[0];
      expect(submitArgs[1]).toMatch(/^go\n\n/);
      expect(submitArgs[3]).toMatch(/^[a-z0-9]{6}$/);
      expect(submitArgs[1]).toContain(`DAINTREE-NEEDS-YOU-${submitArgs[3]}`);
    });

    it("refuses an exited or trashed terminal", async () => {
      pty.getTerminalAsync.mockResolvedValueOnce({ kind: "terminal", hasPty: false });
      pty.getTerminalAsync.mockResolvedValueOnce({ kind: "terminal", isTrashed: true });
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

      const exited = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "ls" }),
        deps
      );
      const trashed = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "ls" }),
        deps
      );

      expect(exited?.ok).toBe(false);
      expect(trashed?.ok).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    });

    it.each([
      ["notify", "true"],
      ["replyLines", -1],
      ["waitForReply", "yes"],
      ["waitSeconds", 0],
    ])("refuses a malformed %s rather than submitting without it", async (key, value) => {
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

      const result = await executeViewlessAction(
        request("terminal.sendCommand", { terminalId: "t-1", command: "ls", [key]: value }),
        deps
      );

      expect(result?.ok).toBe(false);
      expect(result && !result.ok ? result.error.code : null).toBe("VALIDATION_ERROR");
      expect(invoke).not.toHaveBeenCalled();
    });

    it("accepts well-formed completion options", async () => {
      const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

      const result = await executeViewlessAction(
        request("terminal.sendCommand", {
          terminalId: "t-1",
          command: "ls",
          notify: true,
          replyLines: 10,
          waitForReply: true,
          waitSeconds: 60,
        }),
        deps
      );

      expect(result?.ok).toBe(true);
      expect(invoke).toHaveBeenCalled();
    });
  });

  describe("worktree.create", () => {
    const OPTIONS = { baseBranch: "main", newBranch: "feature", path: "/repo-wt/feature" };

    it("loads the project into a workspace host with no window, then creates", async () => {
      const hosts = makeHosts(false);
      const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => hosts });

      const result = await executeViewlessAction(
        request("worktree.create", { worktreePath: "/repo", options: OPTIONS }),
        deps
      );

      expect(hosts.prewarmProject).toHaveBeenCalledWith("/repo");
      expect(hosts.waitForReady).toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.WORKTREE_CREATE, [
        { rootPath: "/repo", options: OPTIONS },
      ]);
      expect(result).toMatchObject({
        ok: true,
        result: { worktreeId: "/repo-wt/feature", branch: "feature" },
      });
    });

    it("reuses a host that is already loaded", async () => {
      const hosts = makeHosts(true);
      const { deps } = makeDeps({ getWorkspaceHosts: () => hosts });

      await executeViewlessAction(
        request("worktree.create", { rootPath: "/repo", options: OPTIONS }),
        deps
      );

      expect(hosts.prewarmProject).not.toHaveBeenCalled();
    });

    it("refuses to create from a worktree another project owns", async () => {
      const hosts = makeHosts(true);
      hosts.isWorktreeOwnedByProject.mockResolvedValue(false);
      const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => hosts });

      const result = await executeViewlessAction(
        request("worktree.create", { worktreeId: "/other/repo", options: OPTIONS }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      expect(invoke).not.toHaveBeenCalled();
    });

    it("refuses a worktree whose owner cannot be established", async () => {
      const hosts = makeHosts(true);
      hosts.isWorktreeOwnedByProject.mockResolvedValue(null);
      const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => hosts });

      const result = await executeViewlessAction(
        request("worktree.create", { worktreeId: "/unknown/repo", options: OPTIONS }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      expect(invoke).not.toHaveBeenCalled();
    });

    it("requires a location, as the renderer's schema does", async () => {
      const { deps, invoke } = makeDeps({ getWorkspaceHosts: () => makeHosts(true) });

      const result = await executeViewlessAction(
        request("worktree.create", { options: OPTIONS }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      expect(invoke).not.toHaveBeenCalled();
    });
  });
});
