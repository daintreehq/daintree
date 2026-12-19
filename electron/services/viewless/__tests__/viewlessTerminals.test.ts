import { describe, expect, it, vi } from "vitest";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { CHANNELS } from "../../../ipc/channels.js";
import type { ProjectState } from "../../../../shared/types/project.js";
import { executeViewlessAction } from "../ViewlessActionExecutor.js";
import { makeDeps, makePty, PROJECT, request } from "./viewlessTestDeps.js";

function savedState(terminals: ProjectState["terminals"], extra: Partial<ProjectState> = {}) {
  return { projectId: PROJECT.id, sidebarWidth: 350, terminals, ...extra };
}

type ListResult = {
  terminals: Array<Record<string, unknown> & { id: string }>;
  panelLimit: { count: number; tier: string };
};

describe("terminal.list with no frontend", () => {
  it("lists the saved layout joined with live processes, then live terminals it never recorded", async () => {
    const pty = makePty({
      "t-agent": {
        kind: "terminal",
        title: "Claude: tests",
        worktreeId: "/repo-wt/a",
        detectedAgentId: "claude",
        agentState: "working",
      },
      "t-orphan": { kind: "terminal", title: "zsh" },
    });
    const { deps } = makeDeps(
      { getPtyReader: () => pty },
      {
        state: savedState([
          {
            id: "t-agent",
            kind: "terminal",
            title: "Claude",
            location: "dock",
            worktreeId: "/repo-wt/old",
          },
          // A saved state is a restart hint, never an observation.
          {
            id: "t-dead",
            kind: "terminal",
            title: "Old shell",
            location: "grid",
            agentState: "working",
          },
        ]),
      }
    );

    const result = await executeViewlessAction(request("terminal.list", {}), deps);

    const { terminals } = (result as { result: ListResult }).result;
    expect(terminals.map((t) => t.id)).toEqual(["t-agent", "t-dead", "t-orphan"]);
    expect(terminals[0]).toMatchObject({
      title: "Claude: tests",
      location: "dock",
      // A live move wins over stale filing.
      worktreeId: "/repo-wt/a",
      agentId: "claude",
      agentState: "working",
      isFocused: false,
      isInputLocked: false,
    });
    expect(terminals[1]).toMatchObject({ agentState: null, title: "Old shell" });
  });

  it("never lists or counts the assistant's own terminal", async () => {
    const pty = makePty({ "t-help": { kind: "terminal", isAssistantTerminal: true } });
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(request("terminal.list", {}), deps);

    expect((result as { result: ListResult }).result.terminals).toEqual([]);
    expect((result as { result: ListResult }).result.panelLimit.count).toBe(0);
  });

  it("lists a terminal only the project inventory can place, one spawned unstamped", async () => {
    const pty = makePty({ "t-legacy": { kind: "terminal" } });
    pty.getAllTerminalsAsync.mockResolvedValue([{ id: "t-legacy", kind: "terminal" }]);
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(request("terminal.list", {}), deps);

    expect((result as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual([
      "t-legacy",
    ]);
    expect((result as { result: ListResult }).result.panelLimit.count).toBe(1);
  });

  it("lists only this project's terminals", async () => {
    const pty = makePty({ "t-1": { kind: "terminal" } });
    pty.getAllTerminalsAsync.mockResolvedValue([
      { id: "t-1", projectId: PROJECT.id, kind: "terminal" },
      { id: "t-other", projectId: "proj-2", kind: "terminal" },
    ]);
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(request("terminal.list", {}), deps);

    expect((result as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual(["t-1"]);
  });

  it("leaves trashed terminals out unless asked for the trash", async () => {
    const pty = makePty({
      "t-1": { kind: "terminal", isTrashed: true },
      "t-2": { kind: "terminal" },
    });
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const all = await executeViewlessAction(request("terminal.list", {}), deps);
    const trash = await executeViewlessAction(
      request("terminal.list", { location: "trash" }),
      deps
    );

    expect((all as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual(["t-2"]);
    expect((trash as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual(["t-1"]);
    expect((all as { result: ListResult }).result.panelLimit.count).toBe(1);
  });

  it("filters by worktree and id", async () => {
    const pty = makePty({
      "t-1": { kind: "terminal", worktreeId: "/repo-wt/a" },
      "t-2": { kind: "terminal", worktreeId: "/repo-wt/b" },
    });
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const byWorktree = await executeViewlessAction(
      request("terminal.list", { worktreeId: "/repo-wt/b" }),
      deps
    );
    const byId = await executeViewlessAction(request("terminal.list", { terminalId: "t-1" }), deps);

    expect((byWorktree as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual([
      "t-2",
    ]);
    expect((byId as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual(["t-1"]);
  });

  it("lists every location for all, each row with its own (#15732)", async () => {
    const pty = makePty({
      "t-grid": { kind: "terminal", worktreeId: "/repo-wt/a" },
      "t-bg": { kind: "terminal", worktreeId: "/repo-wt/a" },
      "t-trash": { kind: "terminal", worktreeId: "/repo-wt/a", isTrashed: true },
      "t-other": { kind: "terminal", worktreeId: "/repo-wt/b" },
    });
    const { deps } = makeDeps(
      { getPtyReader: () => pty },
      {
        state: savedState([
          { id: "t-grid", kind: "terminal", title: "Grid", location: "grid" },
          { id: "t-bg", kind: "terminal", title: "Background", location: "background" },
          {
            id: "t-dock",
            kind: "terminal",
            title: "Dock",
            location: "dock",
            worktreeId: "/repo-wt/a",
          },
        ]),
      }
    );

    const every = await executeViewlessAction(
      request("terminal.list", { worktreeId: "/repo-wt/a", location: "all" }),
      deps
    );
    const byDefault = await executeViewlessAction(
      request("terminal.list", { worktreeId: "/repo-wt/a" }),
      deps
    );

    expect(
      (every as { result: ListResult }).result.terminals.map((t) => [t.id, t.location])
    ).toEqual([
      ["t-grid", "grid"],
      ["t-bg", "background"],
      ["t-dock", "dock"],
      ["t-trash", "trash"],
    ]);
    expect((byDefault as { result: ListResult }).result.terminals.map((t) => t.id)).toEqual([
      "t-grid",
      "t-dock",
    ]);
  });

  it("reads client metadata only off a panel the writer could have written", async () => {
    const pty = makePty({ "t-1": { kind: "terminal" }, "p-1": { kind: "terminal" } });
    const { deps } = makeDeps(
      { getPtyReader: () => pty },
      {
        state: savedState([
          {
            id: "t-1",
            kind: "terminal",
            title: "Shell",
            location: "grid",
            extensionState: { mcp: { ticket: "T-1" }, presetEnv: { SECRET: "x" } },
          },
          {
            id: "p-1",
            kind: "terminal",
            title: "Plugin's",
            location: "grid",
            pluginId: "acme",
            extensionState: { mcp: { ticket: "P-1" } },
          },
        ]),
      }
    );

    const asked = await executeViewlessAction(
      request("terminal.list", { includeClientMetadata: true }),
      deps
    );
    const plain = await executeViewlessAction(request("terminal.list", {}), deps);

    const rows = (asked as { result: ListResult }).result.terminals;
    expect(rows.find((row) => row.id === "t-1")?.clientMetadata).toEqual({ ticket: "T-1" });
    // A plugin owns its whole bag, so a key it chose to call `mcp` is not read.
    expect(rows.find((row) => row.id === "p-1")?.clientMetadata).toBeNull();
    expect(JSON.stringify(rows)).not.toContain("SECRET");
    for (const row of (plain as { result: ListResult }).result.terminals) {
      expect(row).not.toHaveProperty("clientMetadata");
    }
  });

  it("refuses an ownership filter, which only main can answer", async () => {
    const { deps } = makeDeps({ getPtyReader: () => makePty() });

    const result = await executeViewlessAction(request("terminal.list", { owned: true }), deps);

    expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
  });
});

describe("terminal.getOutput with no frontend", () => {
  it("reads a terminal's tail with ANSI stripped", async () => {
    const pty = makePty(
      { "t-1": { kind: "terminal" } },
      { "t-1": "\x1b[32mok\x1b[0m\nline two\n" }
    );
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(
      request("terminal.getOutput", { terminalId: "t-1", maxLines: 10 }),
      deps
    );

    expect(result).toMatchObject({ ok: true, result: { terminalId: "t-1", truncated: false } });
    const content = (result as { result: { content: string } }).result.content;
    expect(content).toContain("ok");
    expect(content).toContain("line two");
    expect(content).not.toContain("\x1b");
  });

  it("reads the input box by the record's agent, and as unknown when the record can't be read (#16189)", async () => {
    const screen =
      "⏺ Done.\r\n────────\r\n❯ \x1b[2mopen the PR\x1b[22m\r\n────────\r\n  ? for shortcuts";
    const pty = makePty(
      { "t-1": { kind: "terminal", launchAgentId: "claude" } },
      { "t-1": screen }
    );
    const { deps } = makeDeps({ getPtyReader: () => pty });
    const read = async () =>
      (
        (await executeViewlessAction(
          request("terminal.getOutput", { terminalId: "t-1" }),
          deps
        )) as { result: { content: string; inputLine: unknown } }
      ).result;

    const seen = await read();
    expect(seen.inputLine).toEqual({ state: "suggestion", text: "open the PR" });
    expect(seen.content).toContain("\n❯ [suggested by Claude Code: open the PR]\n");

    // The output itself is still read; only the box goes unread.
    pty.getTerminalAsync.mockRejectedValueOnce(new Error("host gone"));
    const unread = await read();
    expect(unread.inputLine).toEqual({ state: "unknown", text: "" });
    expect(unread.content).toContain("\n❯ open the PR\n");
  });

  it("answers another project's terminal as one that is not there", async () => {
    const pty = makePty({}, { "t-other": "secret output" });
    const { deps } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(
      request("terminal.getOutput", { terminalId: "t-other" }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: { content: null, error: expect.any(String) },
    });
    expect(pty.getSerializedStateAsync).not.toHaveBeenCalled();
  });
});

describe("terminal.getStatus with no frontend", () => {
  it("answers from the pty-host read main already serves", async () => {
    const { deps } = makeDeps({
      readTerminalStatus: async (_args, projectId) =>
        ({
          terminals: [{ terminalId: `from-${projectId}` }],
          source: "pty",
          unavailableFields: [],
        }) as never,
    });

    const result = await executeViewlessAction(
      request("terminal.getStatus", { terminalIds: ["t-1"] }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: { terminals: [{ terminalId: "from-proj-1" }] },
    });
  });

  it("reports a call it cannot answer as invalid, not as a failure to retry", async () => {
    const { deps } = makeDeps({
      readTerminalStatus: async () => {
        throw new McpError(ErrorCode.InvalidParams, "name the terminals");
      },
    });

    const result = await executeViewlessAction(
      request("terminal.getStatus", { terminalIds: [] }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
  });

  describe("naming no terminals: the fleet a view would pick (#13501)", () => {
    function fleet() {
      const pty = makePty({
        "t-grid": { kind: "terminal", worktreeId: "/repo-wt/a" },
        "t-dock": { kind: "terminal", worktreeId: "/repo-wt/b" },
        "t-trash": { kind: "terminal", isTrashed: true },
        "t-unsaved": { kind: "terminal" },
      });
      const readTerminalStatus = vi.fn(async (args: unknown) => ({
        terminals: ((args as { terminalIds: string[] }).terminalIds ?? []).map((terminalId) => ({
          terminalId,
          agentId: null,
          agentState: null,
        })),
        source: "pty" as const,
        unavailableFields: [],
      }));
      const { deps } = makeDeps(
        { getPtyReader: () => pty, readTerminalStatus: readTerminalStatus as never },
        {
          state: savedState([
            { id: "t-dock", kind: "terminal", title: "Dock", location: "dock" },
            { id: "t-grid", kind: "terminal", title: "Grid", location: "grid" },
            { id: "t-bg", kind: "terminal", title: "Background", location: "background" },
          ]),
        }
      );
      return { deps, readTerminalStatus };
    }

    it("reads the project's panels in layout order, leaving out the trash and the background", async () => {
      const { deps, readTerminalStatus } = fleet();

      const result = await executeViewlessAction(
        request("terminal.getStatus", { includeOutput: true }),
        deps
      );

      expect(readTerminalStatus).toHaveBeenCalledWith(
        { includeOutput: true, terminalIds: ["t-dock", "t-grid", "t-unsaved"] },
        PROJECT.id
      );
      expect(result).toMatchObject({ ok: true });
    });

    it("filters by worktree and by location as a view does", async () => {
      const { deps, readTerminalStatus } = fleet();

      await executeViewlessAction(
        request("terminal.getStatus", { worktreeId: "/repo-wt/a" }),
        deps
      );
      await executeViewlessAction(request("terminal.getStatus", { location: "trash" }), deps);

      expect(
        readTerminalStatus.mock.calls.map(
          ([args]) => (args as { terminalIds: string[] }).terminalIds
        )
      ).toEqual([["t-grid"], ["t-trash"]]);
    });

    it("reads every location for all (#15732)", async () => {
      const { deps, readTerminalStatus } = fleet();

      await executeViewlessAction(request("terminal.getStatus", { location: "all" }), deps);

      expect(readTerminalStatus).toHaveBeenCalledWith(
        { location: "all", terminalIds: ["t-dock", "t-grid", "t-bg", "t-trash", "t-unsaved"] },
        PROJECT.id
      );
    });

    it("reads only the named terminals when every location is asked for too (#15732)", async () => {
      const { deps, readTerminalStatus } = fleet();

      const result = await executeViewlessAction(
        request("terminal.getStatus", { terminalIds: ["t-trash", "t-bg"], location: "all" }),
        deps
      );

      expect(readTerminalStatus).toHaveBeenCalledWith(
        { terminalIds: ["t-trash", "t-bg"], location: "all" },
        PROJECT.id
      );
      expect(
        (result as { result: { terminals: Array<{ terminalId: string }> } }).result.terminals.map(
          (t) => t.terminalId
        )
      ).toEqual(["t-trash", "t-bg"]);
    });

    it.each(["terminal.list", "terminal.getStatus"])(
      "refuses a location %s doesn't know",
      async (actionId) => {
        const { deps } = fleet();

        const result = await executeViewlessAction(request(actionId, { location: "bogus" }), deps);

        expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      }
    );

    it("answers an empty fleet with no terminals rather than an error", async () => {
      const { deps, readTerminalStatus } = fleet();

      const result = await executeViewlessAction(
        request("terminal.getStatus", { worktreeId: "/repo-wt/none" }),
        deps
      );

      expect(result).toMatchObject({ ok: true, result: { terminals: [], source: "pty" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();
    });

    it("refuses a fleet the pty-host couldn't list whole, rather than reporting it short", async () => {
      const { deps, readTerminalStatus } = fleet();
      const pty = deps.getPtyReader()!;
      deps.getPtyReader = () => ({
        ...pty,
        getAllTerminalsWithCompletenessAsync: async () => ({
          terminals: await pty.getAllTerminalsAsync(),
          degraded: true,
        }),
      });

      const result = await executeViewlessAction(request("terminal.getStatus", {}), deps);

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();
    });

    it("refuses a fleet whose saved panels couldn't be read, rather than reporting it short", async () => {
      const { deps, readTerminalStatus } = fleet();
      deps.getProjectState = async () => {
        throw new Error("state kept changing");
      };

      const result = await executeViewlessAction(request("terminal.getStatus", {}), deps);

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();
    });

    it("refuses a fleet whose project inventory went unanswered", async () => {
      const { deps, readTerminalStatus } = fleet();
      const pty = deps.getPtyReader()!;
      deps.getPtyReader = () => ({
        ...pty,
        getTerminalsForProjectAsync: async (_projectId, options) => {
          if (options?.strict) throw new Error("shard didn't answer");
          return [];
        },
      });

      const result = await executeViewlessAction(request("terminal.getStatus", {}), deps);

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();
    });

    it("reads a fleet larger than one status read takes in batches, in layout order", async () => {
      const records = Object.fromEntries(
        Array.from({ length: 300 }, (_, i) => [
          `t-${String(i).padStart(3, "0")}`,
          { kind: "terminal" },
        ])
      );
      const readTerminalStatus = vi.fn(async (args: unknown) => ({
        terminals: (args as { terminalIds: string[] }).terminalIds.map((terminalId) => ({
          terminalId,
          agentId: null,
          agentState: null,
        })),
        source: "pty" as const,
        unavailableFields: [],
      }));
      const { deps } = makeDeps({
        getPtyReader: () => makePty(records),
        readTerminalStatus: readTerminalStatus as never,
      });

      const result = await executeViewlessAction(request("terminal.getStatus", {}), deps);

      expect(
        readTerminalStatus.mock.calls.map(
          ([args]) => (args as { terminalIds: string[] }).terminalIds.length
        )
      ).toEqual([256, 44]);
      const ids = (
        result as { result: { terminals: Array<{ terminalId: string }> } }
      ).result.terminals.map((entry) => entry.terminalId);
      expect(ids).toEqual(Object.keys(records));
    });

    it("refuses arguments a view would refuse, whatever the fleet holds", async () => {
      const { deps, readTerminalStatus } = fleet();

      const result = await executeViewlessAction(
        request("terminal.getStatus", { worktreeId: "/repo-wt/none", includeOutput: "yes" }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();
    });

    it("refuses a delivery check that names no terminals, as a view does", async () => {
      const { deps, readTerminalStatus } = fleet();

      const result = await executeViewlessAction(
        request("terminal.getStatus", { submissionToken: "tok" }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(readTerminalStatus).not.toHaveBeenCalled();
    });
  });
});

describe("terminal.close with no frontend", () => {
  it("trashes the process and takes the panel out of the saved layout", async () => {
    const pty = makePty({ "t-1": { kind: "terminal" }, "t-2": { kind: "terminal" } });
    const { deps, store, invoke } = makeDeps(
      { getPtyReader: () => pty },
      {
        state: savedState(
          [
            { id: "t-1", kind: "terminal", title: "One", location: "grid" },
            { id: "t-2", kind: "terminal", title: "Two", location: "dock" },
          ],
          {
            tabGroups: [{ id: "g", location: "grid", activeTabId: "t-1", panelIds: ["t-1"] }],
            mruList: ["terminal:t-1", "terminal:t-2"],
            terminalSizes: { "t-1": { cols: 80, rows: 24 } },
            terminalLayout: { focusedTerminalId: "t-1", maximizedTerminalId: "t-2" },
          }
        ),
      }
    );

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "t-1" }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: ["t-1"] } });
    expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.TERMINAL_TRASH, ["t-1"]);
    const state = store.read();
    expect(state?.terminals.map((t) => t.id)).toEqual(["t-2"]);
    expect(state?.tabGroups).toEqual([]);
    expect(state?.mruList).toEqual(["terminal:t-2"]);
    expect(state?.terminalSizes).toEqual({});
    expect(state?.terminalLayout).toEqual({ maximizedTerminalId: "t-2" });
  });

  it("never reports a terminal closed when the pty-host could not be read", async () => {
    const pty = makePty({ "t-1": { kind: "terminal" } });
    pty.getTerminalAsync.mockRejectedValue(new Error("pty-host timed out"));
    const { deps, store, invoke } = makeDeps(
      { getPtyReader: () => pty },
      { state: savedState([{ id: "t-1", kind: "terminal", title: "One", location: "grid" }]) }
    );

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "t-1" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
    expect(pty.getTerminalAsync).toHaveBeenCalledWith("t-1", undefined, { strict: true });
    expect(invoke).not.toHaveBeenCalled();
    expect(store.read()?.terminals.map((t) => t.id)).toEqual(["t-1"]);
  });

  it("drops a trashed terminal the layout still names, without trashing it again", async () => {
    const pty = makePty({ "t-1": { kind: "terminal", isTrashed: true } });
    const { deps, store, invoke } = makeDeps(
      { getPtyReader: () => pty },
      { state: savedState([{ id: "t-1", kind: "terminal", title: "One", location: "grid" }]) }
    );

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "t-1" }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: [] } });
    expect(invoke).not.toHaveBeenCalled();
    expect(store.read()?.terminals).toEqual([]);
  });

  it("reports nothing closed for a terminal already in the trash", async () => {
    const pty = makePty({ "t-1": { kind: "terminal", isTrashed: true } });
    const { deps, invoke } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "t-1" }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: [] } });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("closes a saved panel with no process by forgetting it", async () => {
    const { deps, store, invoke } = makeDeps(
      { getPtyReader: () => makePty() },
      { state: savedState([{ id: "b-1", kind: "browser", title: "Docs", location: "grid" }]) }
    );

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "b-1" }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: ["b-1"] } });
    expect(invoke).not.toHaveBeenCalled();
    expect(store.read()?.terminals).toEqual([]);
  });

  it("stops a dev preview's server, which runs under its own terminal id", async () => {
    const { deps, store, invoke } = makeDeps(
      { getPtyReader: () => makePty() },
      {
        state: savedState([{ id: "p-1", kind: "dev-preview", title: "Preview", location: "grid" }]),
      }
    );

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "p-1" }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: ["p-1"] } });
    expect(invoke).toHaveBeenCalledWith(PROJECT.id, CHANNELS.DEV_PREVIEW_STOP_BY_PANEL, [
      { panelId: "p-1" },
    ]);
    expect(store.read()?.terminals).toEqual([]);
  });

  it("rejects an id this project has no panel for", async () => {
    const { deps } = makeDeps({ getPtyReader: () => makePty() });

    const result = await executeViewlessAction(
      request("terminal.close", { terminalId: "nope" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
  });

  it("needs an explicit id, with no focused panel to fall back on", async () => {
    const { deps } = makeDeps({ getPtyReader: () => makePty() });

    const result = await executeViewlessAction(request("terminal.close", {}), deps);

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
  });
});

const SENDER = { source: "assistant", principal: "abc" } as const;

describe("terminal.interrupt with no frontend", () => {
  it("sends the cancel keystrokes to an agent mid-turn", async () => {
    const pty = makePty({
      "t-1": { kind: "terminal", detectedAgentId: "claude", agentState: "working" },
    });
    const { deps, send } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(
      { ...request("terminal.interrupt", { terminalId: "t-1" }), inputWriter: SENDER },
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: { terminalId: "t-1", agentId: "claude", agentStateAtDispatch: "working" },
    });
    expect(send).toHaveBeenCalledWith(PROJECT.id, CHANNELS.TERMINAL_BATCH_DOUBLE_ESCAPE, [
      ["t-1"],
      SENDER,
    ]);
  });

  it.each([
    ["an idle agent", { kind: "terminal", detectedAgentId: "claude", agentState: "idle" }],
    [
      "a trashed agent",
      { kind: "terminal", detectedAgentId: "claude", agentState: "working", isTrashed: true },
    ],
    ["a plain shell", { kind: "terminal" }],
    [
      "an exited agent",
      { kind: "terminal", launchAgentId: "claude", isExited: true, agentState: "working" },
    ],
  ])("refuses %s and writes nothing", async (_label, record) => {
    const { deps, send } = makeDeps({ getPtyReader: () => makePty({ "t-1": record }) });

    const result = await executeViewlessAction(
      request("terminal.interrupt", { terminalId: "t-1" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("terminal.sendKeys with no frontend", () => {
  it("writes each named key in order and reads the screen back", async () => {
    const pty = makePty({ "t-1": { kind: "terminal" } }, { "t-1": "Trust this folder?\n" });
    const { deps, send } = makeDeps({ getPtyReader: () => pty });

    const result = await executeViewlessAction(
      {
        ...request("terminal.sendKeys", { terminalId: "t-1", keys: ["Down", "Enter"] }),
        inputWriter: SENDER,
      },
      deps
    );

    expect(send.mock.calls).toEqual([
      [PROJECT.id, CHANNELS.TERMINAL_INPUT, ["t-1", "\x1b[B", SENDER]],
      [PROJECT.id, CHANNELS.TERMINAL_INPUT, ["t-1", "\r", SENDER]],
    ]);
    expect(result).toMatchObject({
      ok: true,
      result: {
        terminalId: "t-1",
        keys: ["Down", "Enter"],
        screen: expect.stringContaining("Trust"),
      },
    });
  });

  it("says whether the screen changed across the keys, only when both reads came back (#16209)", async () => {
    const screens: Record<string, string> = { "t-1": "❯ Keep auto (1m tokens)\n" };
    const pty = makePty({ "t-1": { kind: "terminal" } }, screens);
    const { deps, send } = makeDeps({ getPtyReader: () => pty });
    const press = () =>
      executeViewlessAction(
        request("terminal.sendKeys", { terminalId: "t-1", keys: ["Escape"] }),
        deps
      );

    await expect(press()).resolves.toMatchObject({ result: { screenChanged: false } });

    send.mockImplementation(() => {
      screens["t-1"] = "❯ \n";
    });
    await expect(press()).resolves.toMatchObject({ result: { screenChanged: true } });

    delete screens["t-1"];
    const unread = await press();
    expect((unread as { result: object }).result).not.toHaveProperty("screenChanged");
  });

  it("refuses a terminal this project does not have", async () => {
    const { deps, send } = makeDeps({ getPtyReader: () => makePty() });

    const result = await executeViewlessAction(
      request("terminal.sendKeys", { terminalId: "t-x", keys: ["Enter"] }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a call with neither keys nor an option to choose", async () => {
    const { deps, send } = makeDeps({
      getPtyReader: () => makePty({ "t-1": { kind: "terminal" } }),
    });

    const result = await executeViewlessAction(
      request("terminal.sendKeys", { terminalId: "t-1" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("terminal.list restore metadata with no frontend (#14017)", () => {
  it("reports it while the saved record still describes the pane, and only then", async () => {
    const lastSeen = { agentState: "idle" as const, at: 4_000 };
    const pty = makePty({
      "t-live": { kind: "terminal", agentState: "working" },
      "t-left-hold": { kind: "terminal", agentState: "working" },
    });
    const { deps } = makeDeps(
      { getPtyReader: () => pty },
      {
        state: savedState([
          // The process restore rebuilt is still running.
          {
            id: "t-live",
            kind: "terminal",
            title: "Claude",
            location: "grid",
            restoreProvenance: { at: 5_000, disposition: "resume", lastSeen },
          },
          // Still held: no process, and the hold is on.
          {
            id: "t-held",
            kind: "terminal",
            title: "Claude",
            location: "grid",
            restoreRecovery: { reason: "held-by-plugin" },
            restoreProvenance: { at: 5_000, disposition: "held", lastSeen },
          },
          // Running, though the layout still records the hold it left before
          // the window saved the launch: running wins, and nothing is reported.
          {
            id: "t-left-hold",
            kind: "terminal",
            title: "Claude",
            location: "grid",
            restoreRecovery: { reason: "resume-deferred" },
            restoreProvenance: { at: 5_000, disposition: "held", lastSeen },
          },
          // Neither running nor held: the next view rebuilds it afresh.
          {
            id: "t-gone",
            kind: "terminal",
            title: "Claude",
            location: "grid",
            restoreProvenance: { at: 5_000, disposition: "resume", lastSeen },
          },
        ]),
      }
    );

    const result = await executeViewlessAction(request("terminal.list", {}), deps);

    const { terminals } = (result as { result: ListResult }).result;
    const byId = Object.fromEntries(terminals.map((t) => [t.id, t]));
    expect(byId["t-live"]?.restored).toEqual({ at: 5_000, disposition: "resume", lastSeen });
    expect(byId["t-held"]?.restored).toEqual({
      at: 5_000,
      disposition: "held",
      heldReason: "held-by-plugin",
      lastSeen,
    });
    expect(byId["t-left-hold"]).not.toHaveProperty("restored");
    expect(byId["t-gone"]).not.toHaveProperty("restored");
  });
});

// An Assistant with no view holding a worker it launched (#18178): main's
// gate checked ownership, so this writes the saved layout a restore reads.
describe("terminal.setHoldOnRestartOwned with no frontend", () => {
  function holdDeps() {
    return makeDeps(
      {},
      {
        state: savedState(
          [
            {
              id: "t-worker",
              kind: "terminal",
              title: "Claude: review",
              location: "grid",
              launchAgentId: "claude",
              agentSessionId: "sess-w",
            },
            { id: "t-shell", kind: "terminal", title: "zsh", location: "grid" },
            {
              id: "t-browser",
              kind: "browser",
              title: "Docs",
              location: "grid",
              launchAgentId: "claude",
            },
          ],
          { mruList: ["terminal:t-worker"] }
        ),
      }
    );
  }

  it("holds and releases the saved agent panel, leaving everything else as it was", async () => {
    const { deps, store } = holdDeps();
    const before = store.read();

    const held = await executeViewlessAction(
      request("terminal.setHoldOnRestartOwned", { terminalId: "t-worker", hold: true }),
      deps
    );

    expect(held).toEqual({ ok: true, result: { terminalId: "t-worker", holdOnRestart: true } });
    const afterHold = store.read();
    expect(afterHold?.terminals.find((t) => t.id === "t-worker")).toEqual({
      ...before?.terminals.find((t) => t.id === "t-worker"),
      holdOnRestart: true,
    });
    expect(afterHold?.terminals.filter((t) => t.id !== "t-worker")).toEqual(
      before?.terminals.filter((t) => t.id !== "t-worker")
    );
    expect(afterHold?.mruList).toEqual(["terminal:t-worker"]);

    const released = await executeViewlessAction(
      request("terminal.setHoldOnRestartOwned", { terminalId: "t-worker", hold: false }),
      deps
    );

    expect(released).toEqual({
      ok: true,
      result: { terminalId: "t-worker", holdOnRestart: false },
    });
    expect(store.read()).toEqual(before);
  });

  it.each(["t-shell", "t-browser", "t-missing"])(
    "refuses %s, which restore never holds, and writes nothing",
    async (terminalId) => {
      const { deps, store } = holdDeps();
      const before = store.read();

      const result = await executeViewlessAction(
        request("terminal.setHoldOnRestartOwned", { terminalId, hold: true }),
        deps
      );

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(JSON.stringify(result)).toContain("not an agent terminal");
      expect(store.read()).toEqual(before);
    }
  );

  it("refuses a call without a boolean hold", async () => {
    const { deps, store } = holdDeps();
    const before = store.read();

    const result = await executeViewlessAction(
      request("terminal.setHoldOnRestartOwned", { terminalId: "t-worker" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(store.read()).toEqual(before);
  });
});

describe("terminal.closeOwned as a held pane's close with no frontend (#18406)", () => {
  const HOLD = { reason: "host-ended-uncleanly", restoredAt: 5_000 };
  const heldSnapshot = (extra: Record<string, unknown> = {}) =>
    ({
      id: "h-1",
      kind: "terminal",
      title: "Review",
      location: "grid",
      cwd: "/repo",
      launchAgentId: "claude",
      restoreRecovery: { reason: "host-ended-uncleanly" },
      restoreProvenance: { at: 5_000, disposition: "held" },
      ...extra,
    }) as ProjectState["terminals"][number];

  it("forgets a pane the layout still holds as asked, trashing no process", async () => {
    const { deps, store, invoke } = makeDeps(
      { getPtyReader: () => makePty() },
      { state: savedState([heldSnapshot()]) }
    );

    const result = await executeViewlessAction(
      request("terminal.closeOwned", { terminalId: "h-1", held: HOLD }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: ["h-1"] } });
    expect(invoke).not.toHaveBeenCalled();
    expect(store.read()?.terminals).toEqual([]);
  });

  it.each([
    ["no longer held", heldSnapshot({ restoreRecovery: undefined })],
    ["held for another reason", heldSnapshot({ restoreRecovery: { reason: "held-by-plugin" } })],
    [
      "held again by a later restore",
      heldSnapshot({ restoreProvenance: { at: 9_000, disposition: "held" } }),
    ],
    ["in the trash", heldSnapshot({ location: "trash" })],
    ["not a terminal", heldSnapshot({ kind: "browser" })],
  ])("leaves a pane %s where it is", async (_what, snapshot) => {
    const { deps, store } = makeDeps(
      { getPtyReader: () => makePty() },
      { state: savedState([snapshot]) }
    );

    const result = await executeViewlessAction(
      request("terminal.closeOwned", { terminalId: "h-1", held: HOLD }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: [] } });
    expect(store.read()?.terminals).toEqual([snapshot]);
  });

  it("leaves a pane a spawn took while the write waited its turn", async () => {
    const pty = makePty();
    const { deps, store } = makeDeps(
      { getPtyReader: () => pty },
      { state: savedState([heldSnapshot()]) }
    );
    const queued = store.enqueueProjectStateUpdate.getMockImplementation()!;
    store.enqueueProjectStateUpdate.mockImplementationOnce(async (projectId, updater) => {
      pty.records["h-1"] = { kind: "terminal" };
      return queued(projectId, updater);
    });

    const result = await executeViewlessAction(
      request("terminal.closeOwned", { terminalId: "h-1", held: HOLD }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: [] } });
    expect(store.read()?.terminals.map((t) => t.id)).toEqual(["h-1"]);
  });

  it("leaves a pane a spawn placed in no project took while the write waited", async () => {
    const pty = makePty();
    const { deps, store } = makeDeps(
      { getPtyReader: () => pty },
      { state: savedState([heldSnapshot()]) }
    );
    const queued = store.enqueueProjectStateUpdate.getMockImplementation()!;
    store.enqueueProjectStateUpdate.mockImplementationOnce(async (projectId, updater) => {
      pty.unplaced.set("h-1", 1);
      return queued(projectId, updater);
    });

    const result = await executeViewlessAction(
      request("terminal.closeOwned", { terminalId: "h-1", held: HOLD }),
      deps
    );

    expect(result).toEqual({ ok: true, result: { closedIds: [] } });
    expect(store.read()?.terminals.map((t) => t.id)).toEqual(["h-1"]);
  });

  it.each([
    [
      "isn't the held pane",
      heldSnapshot({ restoreRecovery: undefined, restoreProvenance: undefined }),
    ],
    ["is held the same way, in another folder", heldSnapshot({ cwd: "/repo-wt/other" })],
  ])("forgets nothing when another saved row under the id %s", async (_what, other) => {
    for (const rows of [
      [heldSnapshot(), other],
      [other, heldSnapshot()],
    ]) {
      const { deps, store } = makeDeps(
        { getPtyReader: () => makePty() },
        { state: savedState(rows) }
      );

      const result = await executeViewlessAction(
        request("terminal.closeOwned", { terminalId: "h-1", held: HOLD }),
        deps
      );

      expect(result).toEqual({ ok: true, result: { closedIds: [] } });
      expect(store.read()?.terminals).toHaveLength(2);
    }
  });

  it("runs nothing without the hold main checked, or with no pty-host to ask", async () => {
    const { deps, store } = makeDeps(
      { getPtyReader: () => makePty() },
      { state: savedState([heldSnapshot()]) }
    );
    const unguarded = await executeViewlessAction(
      request("terminal.closeOwned", { terminalId: "h-1" }),
      deps
    );
    expect(unguarded).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });

    const blind = makeDeps({ getPtyReader: () => null }, { state: savedState([heldSnapshot()]) });
    const unread = await executeViewlessAction(
      request("terminal.closeOwned", { terminalId: "h-1", held: HOLD }),
      blind.deps
    );
    expect(unread).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
    expect(store.read()?.terminals).toHaveLength(1);
    expect(blind.store.read()?.terminals).toHaveLength(1);
  });
});
