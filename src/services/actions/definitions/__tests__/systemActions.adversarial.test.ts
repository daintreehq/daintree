import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { COPY_TREE_UNMATCHED_SELECTORS } from "@shared/types/ipc/copyTree";
import { COPY_TREE_HISTORY_NAME_MAX_LENGTH } from "@shared/types/ipc/copyTreeHistory";
import type { ActionCallbacks, ActionRegistry, AnyActionDefinition } from "../../actionTypes";
import { createWorktreeStore, setCurrentViewStore } from "@/store/createWorktreeStore";

const filesClientMock = vi.hoisted(() => ({
  search: vi.fn(),
}));

const copyTreeClientMock = vi.hoisted(() => ({
  isAvailable: vi.fn(),
  generate: vi.fn(),
  generateAndCopyFile: vi.fn(),
  injectToTerminal: vi.fn(),
  cancel: vi.fn(),
  getFileTree: vi.fn(),
}));

const slashCommandsClientMock = vi.hoisted(() => ({
  list: vi.fn(),
}));

const systemClientMock = vi.hoisted(() => ({
  openExternal: vi.fn(),
  openPath: vi.fn(),
  checkCommand: vi.fn(),
  checkDirectory: vi.fn(),
  getHomeDir: vi.fn(),
  getResourceProfileSnapshot: vi.fn(),
}));

const cliAvailabilityClientMock = vi.hoisted(() => ({
  get: vi.fn(),
  refresh: vi.fn(),
}));

const artifactClientMock = vi.hoisted(() => ({
  saveToFile: vi.fn(),
  applyPatch: vi.fn(),
}));

const notifyMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/notify", () => ({ notify: notifyMock }));

// The host's own probe of the project folder, which a project's root copy
// waits on (#13210). Answers "no repository here" unless a case says otherwise.
const worktreeClientMock = vi.hoisted(() => ({
  getAllWithStatus: vi.fn(async () => ({ worktrees: [], gitBacked: false as boolean | null })),
}));

vi.mock("@/clients/worktreeClient", () => ({ worktreeClient: worktreeClientMock }));

vi.mock("@/clients", () => ({
  filesClient: filesClientMock,
  copyTreeClient: copyTreeClientMock,
  slashCommandsClient: slashCommandsClientMock,
  systemClient: systemClientMock,
  cliAvailabilityClient: cliAvailabilityClientMock,
  artifactClient: artifactClientMock,
  // usePanelStore (pulled in transitively via useContextInjection) constructs
  // panelPersistence with projectClient at module load.
  projectClient: {
    getTerminals: vi.fn().mockResolvedValue([]),
    setTerminals: vi.fn().mockResolvedValue(undefined),
    setTabGroups: vi.fn().mockResolvedValue(undefined),
    getSettings: vi.fn().mockResolvedValue(null),
  },
}));

import { registerSystemActions } from "../systemActions";
import { usePanelStore } from "@/store/panelStore";
import { UnactionableTargetError } from "@/services/actions/unactionableTarget";
import {
  setWorktreePathIndexAccessor,
  resetStoreAccessorsForTesting,
} from "@/store/storeAccessors";
import {
  registerCopyTreeNoticePresenter,
  _resetCopyTreeNoticePresenterForTest,
  type CopyTreeCompletionNotice,
} from "@/lib/copyTreeFeedback";
import type { ActionSource } from "@shared/types/actions";
import { useCopyTreeRunStore } from "@/store/copyTreeRunStore";

function setupActions(): {
  run: (id: string, args?: unknown, ctx?: Record<string, unknown>) => Promise<unknown>;
  getDef: (id: string) => AnyActionDefinition;
} {
  const actions: ActionRegistry = new Map();
  const callbacks: ActionCallbacks = {} as unknown as ActionCallbacks;
  registerSystemActions(actions, callbacks);
  const getDef = (id: string): AnyActionDefinition => {
    const factory = actions.get(id);
    if (!factory) throw new Error(`missing ${id}`);
    return factory() as AnyActionDefinition;
  };
  return {
    run: async (id, args, ctx) => getDef(id).run(args, (ctx ?? {}) as never),
    getDef,
  };
}

/**
 * A plausible file-backed CopyTreeResult, i.e. what the IPC layer actually
 * answers with. The copyTree actions project their MCP result out of this, so a
 * bare `undefined` mock would only prove they never look at it.
 */
const COPY_TREE_RESULT = {
  content: "",
  fileCount: 3,
  filePath: "/tmp/daintree-context/repo-main-x.xml",
  outputBytes: 2048,
  outputFormatVersion: "copytree-xml@1",
  stats: { totalSize: 4096, duration: 12 },
};

beforeEach(() => {
  vi.clearAllMocks();
  // The worktree path index leaks across files otherwise, so a later suite
  // would inherit whichever map the last path-resolution test installed.
  resetStoreAccessorsForTesting();
  // The completion-toast assertions below are FALLBACK coverage: they hold
  // because no presenter is registered. Reset explicitly so a future test that
  // registers one can't make ordering matter, and settle the run counter.
  _resetCopyTreeNoticePresenterForTest();
  useCopyTreeRunStore.setState({ activeRunCount: 0 });
  for (const fn of Object.values(filesClientMock)) fn.mockResolvedValue(undefined);
  for (const fn of Object.values(copyTreeClientMock)) fn.mockResolvedValue(undefined);
  for (const fn of Object.values(slashCommandsClientMock)) fn.mockResolvedValue(undefined);
  copyTreeClientMock.generate.mockResolvedValue({ ...COPY_TREE_RESULT });
  copyTreeClientMock.generateAndCopyFile.mockResolvedValue({ ...COPY_TREE_RESULT });
  copyTreeClientMock.injectToTerminal.mockResolvedValue({
    ...COPY_TREE_RESULT,
    filePath: undefined,
  });
});

describe("systemActions adversarial", () => {
  describe("files.search", () => {
    it("falls back to ctx.activeWorktreePath when cwd is omitted", async () => {
      const { run } = setupActions();
      await run("files.search", { query: "Foo" }, { activeWorktreePath: "/repo" });
      expect(filesClientMock.search).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/repo", query: "Foo" })
      );
    });

    it("prefers explicit cwd over ctx", async () => {
      const { run } = setupActions();
      await run("files.search", { cwd: "/explicit", query: "Foo" }, { activeWorktreePath: "/ctx" });
      expect(filesClientMock.search).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/explicit" })
      );
    });

    it("throws when cwd is omitted and no active worktree", async () => {
      const { run } = setupActions();
      await expect(run("files.search", { query: "Foo" })).rejects.toThrow("No active worktree");
    });
  });

  describe("slashCommands.list", () => {
    it("preserves explicit agentId", async () => {
      const { run } = setupActions();
      await run("slashCommands.list", { agentId: "codex" });
      expect(slashCommandsClientMock.list).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "codex" })
      );
    });

    it("forwards projectPath unchanged", async () => {
      const { run } = setupActions();
      await run("slashCommands.list", { projectPath: "/repo" });
      expect(slashCommandsClientMock.list).toHaveBeenCalledWith({
        agentId: "claude",
        projectPath: "/repo",
      });
    });
  });

  describe("copyTree.generate", () => {
    it("falls back to ctx.activeWorktreeId when worktreeId is omitted", async () => {
      const { run } = setupActions();
      await run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" });
      expect(copyTreeClientMock.generate).toHaveBeenCalledWith(
        "wt-active",
        undefined,
        undefined,
        "unknown",
        undefined
      );
    });

    it("forwards options when provided", async () => {
      const { run } = setupActions();
      const options = { format: "xml" as const };
      await run("copyTree.generate", { options }, { activeWorktreeId: "wt-active" });
      expect(copyTreeClientMock.generate).toHaveBeenCalledWith(
        "wt-active",
        options,
        undefined,
        "unknown",
        undefined
      );
    });

    it("forwards the content opt-in so the head is only read when asked for", async () => {
      const { run } = setupActions();
      await run("copyTree.generate", { includeContent: true }, { activeWorktreeId: "wt-active" });
      expect(copyTreeClientMock.generate).toHaveBeenCalledWith(
        "wt-active",
        undefined,
        true,
        "unknown",
        undefined
      );
    });

    it("throws when worktreeId is omitted and no active worktree", async () => {
      const { run } = setupActions();
      await expect(run("copyTree.generate", undefined)).rejects.toThrow("No active worktree");
    });

    it("throws on a generation failure instead of returning it as success data", async () => {
      const { run } = setupActions();
      // A returned value is serialized by the MCP bridge as a SUCCESSFUL tool
      // result, so a failure reported in an `error` field is invisible to an
      // agent checking isError — it has to throw (#11543).
      copyTreeClientMock.generate.mockResolvedValueOnce({
        content: "",
        fileCount: 0,
        error: "copytree exited with code 1",
      });
      await expect(
        run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow("copytree exited with code 1");
    });

    it("returns the file handle and keeps the bundle off the result", async () => {
      const { run } = setupActions();
      // The IPC layer answers with the full CopyTreeResult shape. `content` has
      // to be dropped by this projection, not by the schema: dispatch parses
      // results now (#11539), but a parse REJECTS a value it doesn't like rather
      // than trimming it, so a bundle left in would fail the call, not shrink it.
      // A non-empty sentinel: an empty string would let a projection that
      // forwards `content` unconditionally pass this test anyway.
      copyTreeClientMock.generate.mockResolvedValueOnce({
        content: "LEAKED BUNDLE".repeat(1000),
        fileCount: 3,
        filePath: "/tmp/daintree-context/repo-main-x.xml",
        outputBytes: 31_457_280,
        outputFormatVersion: "copytree-xml@1",
        stats: { totalSize: 4096, duration: 12, estimatedTokens: 7_500_063, truncated: true },
      });

      // The budget scalars DO ride along: they are the only way a caller learns
      // the bundle it is about to read is incomplete, and they cost bytes, not
      // megabytes.
      await expect(
        run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" })
      ).resolves.toEqual({
        filePath: "/tmp/daintree-context/repo-main-x.xml",
        fileCount: 3,
        outputBytes: 31_457_280,
        outputFormatVersion: "copytree-xml@1",
        stats: { totalSize: 4096, duration: 12, estimatedTokens: 7_500_063, truncated: true },
      });
    });

    it("reports a head that was not truncated as such", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generate.mockResolvedValueOnce({
        content: "<files>whole</files>",
        contentTruncated: false,
        fileCount: 1,
        filePath: "/tmp/daintree-context/repo-main-x.xml",
        outputBytes: 20,
      });

      await expect(
        run("copyTree.generate", { includeContent: true }, { activeWorktreeId: "wt-active" })
      ).resolves.toMatchObject({ content: "<files>whole</files>", contentTruncated: false });
    });

    it("carries the head and its truncation flag only when one came back", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generate.mockResolvedValueOnce({
        content: "<files>head</files>",
        contentTruncated: true,
        fileCount: 3,
        filePath: "/tmp/daintree-context/repo-main-x.xml",
        outputBytes: 31_457_280,
      });

      await expect(
        run("copyTree.generate", { includeContent: true }, { activeWorktreeId: "wt-active" })
      ).resolves.toEqual({
        filePath: "/tmp/daintree-context/repo-main-x.xml",
        fileCount: 3,
        outputBytes: 31_457_280,
        content: "<files>head</files>",
        contentTruncated: true,
      });
    });

    it("announces the bundle without claiming it reached the clipboard", async () => {
      // This action writes a temp file and never touches the clipboard, so it
      // needs its own verb and destination rather than the copy wording (#11735).
      const { run } = setupActions();
      await run(
        "copyTree.generate",
        { options: { format: "xml" } },
        {
          activeWorktreeId: "wt-active",
        }
      );
      expect(notifyMock).toHaveBeenCalledTimes(1);
      const payload = notifyMock.mock.calls[0]?.[0] as { message: string; type: string };
      expect(payload.type).toBe("success");
      expect(payload.message).toBe("Bundled 3 files (4 KB) as XML into a temporary file");
      expect(payload.message).not.toContain("clipboard");
    });

    it("offers the bundle completion to a registered presenter before any toast", async () => {
      // The two actions that produce a bundle the user asked for — the clipboard
      // copy and this temp-file generate — both offer their completion to the
      // copy-tree presenter first (none is registered since Copy context left
      // the toolbar, #18514, so in the app both fall through to a toast).
      // Terminal injection is the odd one out: its result lands in a pane, so
      // it is always a plain toast. Asserted as a partition over all
      // three so what's pinned is the distinction between them, not one literal.
      const seenByButton: string[] = [];
      const presenter = vi.fn((notice: { title: string }) => {
        seenByButton.push(notice.title);
        return true;
      });
      const restore = registerCopyTreeNoticePresenter(presenter);
      try {
        const { run } = setupActions();
        const ctx = { activeWorktreeId: "wt-active" };
        const cases: [id: string, args: unknown][] = [
          ["copyTree.generate", undefined],
          ["copyTree.generateAndCopyFile", undefined],
          ["copyTree.injectToTerminal", { terminalId: "t-1" }],
        ];

        const anchored: string[] = [];
        const toasted: string[] = [];
        for (const [id, args] of cases) {
          notifyMock.mockClear();
          presenter.mockClear();
          await run(id, args, ctx);
          // Guards the partition: an action that stopped announcing entirely
          // would otherwise be silently filed under "toasted".
          expect(presenter.mock.calls.length + notifyMock.mock.calls.length).toBe(1);
          (presenter.mock.calls.length === 1 ? anchored : toasted).push(id);
        }

        expect(anchored).toEqual(["copyTree.generate", "copyTree.generateAndCopyFile"]);
        expect(toasted).toEqual(["copyTree.injectToTerminal"]);
        // Each anchored notice must name its OWN destination: distinct titles
        // alone would pass even if both claimed the clipboard, and the whole
        // point of routing the temp-file bundle here is that it says so.
        const [generated, copied] = seenByButton;
        expect(generated).not.toMatch(/clipboard|copied/i);
        expect(generated).toMatch(/generated/i);
        expect(copied).toMatch(/copied/i);
      } finally {
        restore();
        _resetCopyTreeNoticePresenterForTest();
      }
    });

    it("never announces a generate that failed", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generate.mockResolvedValueOnce({
        content: "",
        fileCount: 0,
        error: "copytree exited with code 1",
      });
      await expect(
        run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow();
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("never announces a bundle that produced no file", async () => {
      // requireGeneratedFile throws when filePath is missing; announcing before
      // that check would promise a bundle the caller cannot read.
      const { run } = setupActions();
      copyTreeClientMock.generate.mockResolvedValueOnce({
        content: "",
        fileCount: 3,
      });
      await expect(
        run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow();
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("leaves the toolbar spinner alone so a background bundle never disables the user's button", async () => {
      // The run store drives the Copy context spinner, and that button goes
      // aria-disabled while it spins. Bracketing an agent's background bundle
      // would take the user's own control away for the duration — the run store
      // is for runs the user is waiting on, not for work the assistant started.
      const { run } = setupActions();
      let midFlightCount = -1;
      copyTreeClientMock.generate.mockImplementationOnce(async () => {
        midFlightCount = useCopyTreeRunStore.getState().activeRunCount;
        return { ...COPY_TREE_RESULT };
      });

      await run("copyTree.generate", { worktreeId: "wt-1" }, { dispatchSource: "agent" });

      expect(midFlightCount).toBe(0);
      expect(useCopyTreeRunStore.getState().activeRunCount).toBe(0);
    });

    it("names an agent as the actor on exactly the agent route, and no other", async () => {
      // An autonomous state change reported passively reads as the user's own
      // earlier action landing late, so the agent route says who acted. Swept
      // over the whole ActionSource union rather than agent-vs-user: a
      // regression to `!== "user"` would attribute a menu pick or a plugin
      // dispatch to an agent, which is the same misattribution the actor
      // prefix exists to prevent. The run label is adversarial — it contains
      // the actor word itself — so a title is only counted as attributed when
      // the actor leads it, not when the user's own label happens to say it.
      const SOURCES: ActionSource[] = [
        "user",
        "keybinding",
        "menu",
        "agent",
        "context-menu",
        "plugin",
      ];
      const titles = new Map<ActionSource, string>();
      const seen: CopyTreeCompletionNotice[] = [];
      const restore = registerCopyTreeNoticePresenter((notice) => {
        seen.push(notice);
        return true;
      });
      try {
        const { run } = setupActions();
        for (const dispatchSource of SOURCES) {
          seen.length = 0;
          await run(
            "copyTree.generate",
            { worktreeId: "wt-1", name: "Agent assistant notes" },
            { dispatchSource }
          );
          titles.set(dispatchSource, seen[0]?.title ?? "");
        }
      } finally {
        restore();
        _resetCopyTreeNoticePresenterForTest();
      }

      const attributed = SOURCES.filter((src) => /^Agent\b/.test(titles.get(src) ?? ""));
      expect(attributed).toEqual(["agent"]);
      // Whoever acted, this endpoint writes a temp file — no title may imply
      // the clipboard changed.
      expect([...titles.values()].join(" ")).not.toMatch(/clipboard|copied/i);
    });
  });

  describe("copyTree.generateAndCopyFile", () => {
    it("falls back to ctx.activeWorktreeId when worktreeId is omitted", async () => {
      const { run } = setupActions();
      await run("copyTree.generateAndCopyFile", undefined, { activeWorktreeId: "wt-active" });
      expect(copyTreeClientMock.generateAndCopyFile).toHaveBeenCalledWith(
        "wt-active",
        undefined,
        "unknown",
        undefined
      );
    });

    it("returns the file handle without the bundle", async () => {
      const { run } = setupActions();
      await expect(
        run("copyTree.generateAndCopyFile", undefined, { activeWorktreeId: "wt-active" })
      ).resolves.toEqual({
        filePath: "/tmp/daintree-context/repo-main-x.xml",
        fileCount: 3,
        outputBytes: 2048,
        stats: { totalSize: 4096, duration: 12 },
      });
    });

    it("throws on a failure instead of returning it as success data", async () => {
      const { run } = setupActions();
      // Same trap #11543 fixed for `generate`: a returned value is serialized as
      // a SUCCESSFUL tool result, so an agent checking isError never sees an
      // `error` field riding back beside an empty dump.
      copyTreeClientMock.generateAndCopyFile.mockResolvedValueOnce({
        content: "",
        fileCount: 0,
        error: "Failed to copy file to clipboard: EACCES",
      });
      await expect(
        run("copyTree.generateAndCopyFile", undefined, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow("Failed to copy file to clipboard: EACCES");
    });

    it("leaves the completion to the file browser's replay toast when dispatched from its menu (#18514)", async () => {
      // `replayCopyTreeWithFeedback` dispatches as "context-menu" from the file
      // browser and updates its own progress toast; announcing here too would
      // report it twice.
      const { run } = setupActions();
      const presenter = vi.fn(() => true);
      const restore = registerCopyTreeNoticePresenter(presenter);
      try {
        await run(
          "copyTree.generateAndCopyFile",
          { worktreeId: "wt-1" },
          { dispatchSource: "context-menu", copyTreeRunSource: "file-browser" }
        );
        expect(presenter).not.toHaveBeenCalled();
        expect(notifyMock).not.toHaveBeenCalled();

        // A plugin's context-menu row dispatches as "context-menu" too, with
        // no toast of its own, and a "user" dispatch can carry the same run
        // source: both still announce.
        for (const ctx of [
          { dispatchSource: "context-menu" as const },
          { dispatchSource: "user" as const, copyTreeRunSource: "file-browser" as const },
        ]) {
          presenter.mockClear();
          notifyMock.mockClear();
          await run("copyTree.generateAndCopyFile", { worktreeId: "wt-1" }, ctx);
          expect(presenter.mock.calls.length + notifyMock.mock.calls.length).toBe(1);
        }
      } finally {
        restore();
        _resetCopyTreeNoticePresenterForTest();
      }
    });

    it("brackets the shared run store so the file browser's copy entries track MCP copies", async () => {
      // This is the action MCP clipboard copies and the recents replay land
      // on; File tree options' Copy context holds back while this count is up.
      const { run } = setupActions();
      let midFlightCount = -1;
      copyTreeClientMock.generateAndCopyFile.mockImplementationOnce(async () => {
        midFlightCount = useCopyTreeRunStore.getState().activeRunCount;
        return { ...COPY_TREE_RESULT };
      });

      await run(
        "copyTree.generateAndCopyFile",
        { worktreeId: "wt-1" },
        { dispatchSource: "agent" }
      );

      expect(midFlightCount).toBe(1);
      expect(useCopyTreeRunStore.getState().activeRunCount).toBe(0);
    });

    it("settles the run count even when the copy rejects", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generateAndCopyFile.mockRejectedValueOnce(new Error("boom"));
      await expect(
        run("copyTree.generateAndCopyFile", undefined, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow("boom");
      expect(useCopyTreeRunStore.getState().activeRunCount).toBe(0);
    });

    it("resolves an explicit worktreePath to the id its IPC takes", async () => {
      setWorktreePathIndexAccessor(() => new Map([["wt-landscape", "/repo/landscape"]]));
      const { run } = setupActions();
      await run(
        "copyTree.generateAndCopyFile",
        { worktreePath: "/repo/landscape" },
        { dispatchSource: "agent", activeWorktreeId: "wt-active" }
      );
      // An agent dispatch is recorded as an MCP-sourced run (#11732).
      expect(copyTreeClientMock.generateAndCopyFile).toHaveBeenCalledWith(
        "wt-landscape",
        undefined,
        "mcp",
        undefined
      );
    });

    it("forwards the curated selection to the client untouched", async () => {
      // Without this, swapping the call for `generateAndCopyFile(id, undefined)`
      // leaves every other test here green while external callers silently lose
      // their selection and copy the whole worktree.
      const { getDef, run } = setupActions();
      const options = {
        includePaths: ["src/landscape/generator.ts"],
        filter: ["tests/landscape/*.test.ts"],
        format: "markdown" as const,
      };
      await run(
        "copyTree.generateAndCopyFile",
        { worktreeId: "wt-1", options },
        { dispatchSource: "agent" }
      );
      expect(copyTreeClientMock.generateAndCopyFile).toHaveBeenCalledWith(
        "wt-1",
        options,
        "mcp",
        undefined
      );

      // And the selection SURVIVES the schema transform — `run()` is called
      // directly here, so the transform is otherwise never exercised. Asserting
      // the parsed output rather than `.success`: zod strips unknown keys and
      // still succeeds, so a dropped field would pass a success-only check
      // while real dispatch copied the whole worktree.
      const parsed = getDef("copyTree.generateAndCopyFile").argsSchema?.parse({
        worktreePath: "/repo/landscape",
        options,
      });
      expect(parsed).toEqual({ worktreePath: "/repo/landscape", options });
    });

    it("rejects a blank selection entry instead of widening it to the whole worktree", async () => {
      // An empty selection reads as "everything" downstream, so a blank must be
      // a validation error rather than something quietly dropped.
      const schema = setupActions().getDef("copyTree.generateAndCopyFile").argsSchema;
      // A blank entry and an empty list fail the same way: both leave nothing
      // selected, and nothing selected means everything one layer down.
      for (const options of [
        { includePaths: [""] },
        { includePaths: [] },
        { includePaths: ["src/a.ts", ""] },
        { filter: [""] },
        { filter: [] },
        { filter: "" },
      ]) {
        expect(schema?.safeParse({ options }).success).toBe(false);
      }
      // The valid shapes still pass, so the guard above isn't rejecting everything.
      expect(schema?.safeParse({ options: { includePaths: ["src/a.ts"] } }).success).toBe(true);
      expect(schema?.safeParse({ options: { filter: "src/**" } }).success).toBe(true);
    });

    it("refuses an explicit worktreePath that matches no open worktree", async () => {
      // Must not fall back to the active worktree: the agent named a target,
      // and quietly copying a different one is the failure this guards.
      setWorktreePathIndexAccessor(() => new Map([["wt-known", "/repo/known"]]));
      const { run } = setupActions();
      await expect(
        run(
          "copyTree.generateAndCopyFile",
          { worktreePath: "/repo/gone" },
          { dispatchSource: "agent", activeWorktreeId: "wt-active" }
        )
      ).rejects.toThrow(/no open worktree matches that path/i);
      expect(copyTreeClientMock.generateAndCopyFile).not.toHaveBeenCalled();
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("refuses an agent dispatch that names no worktree, before touching the clipboard", async () => {
      const { run } = setupActions();
      await expect(
        run("copyTree.generateAndCopyFile", undefined, {
          dispatchSource: "agent",
          activeWorktreeId: "wt-active",
        })
      ).rejects.toThrow(/requires an explicit/);
      // The guard has to fire before the copy — a rejected call that already
      // replaced the clipboard is the failure mode this exists to prevent.
      expect(copyTreeClientMock.generateAndCopyFile).not.toHaveBeenCalled();
      expect(notifyMock).not.toHaveBeenCalled();
    });

    describe("worktree-less workspace (#13210)", () => {
      // The view's worktree list has loaded and come back empty: a non-git
      // folder. A scratch never consults it.
      beforeEach(() => {
        const store = createWorktreeStore();
        store.setState({ isInitialized: true, isLoading: false });
        setCurrentViewStore(store);
      });

      it("makes an agent name a worktree while a project's list is still loading", async () => {
        // Before the list arrives, no active worktree proves nothing — this is
        // exactly the window the #11722 guard exists for.
        setCurrentViewStore(createWorktreeStore());
        const { run } = setupActions();
        await expect(
          run("copyTree.generateAndCopyFile", undefined, {
            dispatchSource: "agent",
            projectId: "proj-1",
          })
        ).rejects.toThrow(/requires an explicit/);
        expect(copyTreeClientMock.generateAndCopyFile).not.toHaveBeenCalled();
      });

      it("makes an agent name a worktree while the host has yet to classify the folder", async () => {
        worktreeClientMock.getAllWithStatus.mockResolvedValueOnce({
          worktrees: [],
          gitBacked: null,
        });
        const { run } = setupActions();
        await expect(
          run("copyTree.generateAndCopyFile", undefined, {
            dispatchSource: "agent",
            projectId: "proj-1",
          })
        ).rejects.toThrow(/requires an explicit/);
        expect(copyTreeClientMock.generateAndCopyFile).not.toHaveBeenCalled();
      });

      it.each([
        ["user", "a non-git project", { projectId: "proj-1" }],
        ["agent", "a non-git project", { projectId: "proj-1" }],
        ["user", "a scratch", { scratchId: "scratch-1" }],
      ])(
        "copies the workspace root for a %s dispatch in %s",
        async (dispatchSource, _label, workspace) => {
          // With no worktree there is nothing an agent could inherit by
          // accident, so the explicit-target guard has nothing to protect.
          const { run } = setupActions();
          await run(
            "copyTree.generateAndCopyFile",
            { options: { format: "xml" } },
            { dispatchSource, ...workspace }
          );
          expect(copyTreeClientMock.generateAndCopyFile).toHaveBeenCalledTimes(1);
          const [worktreeId, options] = copyTreeClientMock.generateAndCopyFile.mock.calls[0]!;
          expect(worktreeId).toBeUndefined();
          expect(options).toEqual({ format: "xml" });
        }
      );

      it("still refuses a named worktreePath that matches nothing, rather than widening to the root", async () => {
        setWorktreePathIndexAccessor(() => new Map());
        const { run } = setupActions();
        await expect(
          run(
            "copyTree.generateAndCopyFile",
            { worktreePath: "/repo/gone" },
            { dispatchSource: "agent", projectId: "proj-1" }
          )
        ).rejects.toThrow(/no open worktree matches that path/i);
        expect(copyTreeClientMock.generateAndCopyFile).not.toHaveBeenCalled();
      });

      it("refuses with no workspace of any kind", async () => {
        const { run } = setupActions();
        await expect(
          run("copyTree.generateAndCopyFile", undefined, { dispatchSource: "user" })
        ).rejects.toThrow(/No active worktree/);
        expect(copyTreeClientMock.generateAndCopyFile).not.toHaveBeenCalled();
      });

      it("is ready in the palette for any workspace, worktree or not", () => {
        const palette = setupActions().getDef("copyTree.generateAndCopyFile").palette;
        if (palette?.mode !== "requireContext") throw new Error("expected requireContext");
        expect(palette.isReady({ projectId: "proj-1" })).toBe(true);
        expect(palette.isReady({ scratchId: "scratch-1" })).toBe(true);
        expect(palette.isReady({ activeWorktreeId: "wt-1" })).toBe(true);
        expect(palette.isReady({})).toBe(false);
      });
    });

    it("toasts once on a successful agent dispatch", async () => {
      const { run } = setupActions();
      await run(
        "copyTree.generateAndCopyFile",
        { worktreeId: "wt-1", options: { format: "xml" } },
        { dispatchSource: "agent" }
      );
      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          // The message is computed from the mocked result (3 files, 4 KB, the
          // requested format), so it asserts real composition. The title is
          // pure copy — pinning the wording would force a test edit for a copy
          // tweak, so only require that the toast carries one.
          title: expect.stringMatching(/\S/),
          message: "Copied 3 files (4 KB) as XML to clipboard",
          context: { eventKind: "agent", worktreeId: "wt-1" },
        })
      );
    });

    it("describes the copy without a format when none was requested", async () => {
      const { run } = setupActions();
      await run(
        "copyTree.generateAndCopyFile",
        { worktreeId: "wt-1" },
        { dispatchSource: "agent" }
      );
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Copied 3 files (4 KB) to clipboard" })
      );
    });

    it("addresses the toast to the copied worktree, not the active one", async () => {
      const { run } = setupActions();
      await run(
        "copyTree.generateAndCopyFile",
        { worktreeId: "wt-1" },
        { dispatchSource: "agent", activeWorktreeId: "wt-active" }
      );
      // The nested `context` is a plain object, so it is compared by deep
      // equality rather than partially.
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({ context: { eventKind: "agent", worktreeId: "wt-1" } })
      );
    });

    it.each([
      ["a user-driven dispatch", { dispatchSource: "user" as const }],
      ["a source-less dispatch", {}],
    ])("announces the copy for %s too", async (_label, sourceCtx) => {
      // Inverted in #11735. The old agent-only gate assumed a human already
      // knows their clipboard changed — true of a button with inline feedback,
      // but this action's only human route is the command palette, which shows
      // nothing at all. Silence there was the bug, not the feature.
      const { run } = setupActions();
      await run("copyTree.generateAndCopyFile", undefined, {
        ...sourceCtx,
        activeWorktreeId: "wt-active",
      });
      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          message: "Copied 3 files (4 KB) to clipboard",
          context: { eventKind: "agent", worktreeId: "wt-active" },
        })
      );
    });

    it("never announces success when the copy failed", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generateAndCopyFile.mockResolvedValueOnce({
        content: "",
        fileCount: 0,
        error: "Failed to copy file to clipboard: EACCES",
      });
      await expect(
        run("copyTree.generateAndCopyFile", { worktreeId: "wt-1" }, { dispatchSource: "agent" })
      ).rejects.toThrow("EACCES");
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("never announces success when no file came back", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generateAndCopyFile.mockResolvedValueOnce({
        content: "",
        fileCount: 3,
        // No filePath: the clipboard write had nothing to point at.
      });
      await expect(
        run("copyTree.generateAndCopyFile", { worktreeId: "wt-1" }, { dispatchSource: "agent" })
      ).rejects.toThrow();
      expect(notifyMock).not.toHaveBeenCalled();
    });
  });

  describe("copyTree.injectToTerminal", () => {
    it("falls back to ctx.activeWorktreeId when worktreeId is omitted", async () => {
      const { run } = setupActions();
      await run(
        "copyTree.injectToTerminal",
        { terminalId: "t-1" },
        { activeWorktreeId: "wt-active" }
      );
      // The run carries an id of its own, so a lock mid-run can stop it.
      expect(copyTreeClientMock.injectToTerminal).toHaveBeenCalledWith(
        "t-1",
        "wt-active",
        undefined,
        expect.any(String),
        "unknown",
        undefined
      );
    });

    it("preserves explicit worktreeId over ctx", async () => {
      const { run } = setupActions();
      await run(
        "copyTree.injectToTerminal",
        { terminalId: "t-1", worktreeId: "wt-explicit" },
        { activeWorktreeId: "wt-ctx" }
      );
      expect(copyTreeClientMock.injectToTerminal).toHaveBeenCalledWith(
        "t-1",
        "wt-explicit",
        undefined,
        expect.any(String),
        "unknown",
        undefined
      );
    });

    it("throws when worktreeId is omitted and no active worktree", async () => {
      const { run } = setupActions();
      await expect(run("copyTree.injectToTerminal", { terminalId: "t-1" })).rejects.toThrow(
        "No active worktree"
      );
    });

    describe("into a locked pane (#15644)", () => {
      function setLocked(isInputLocked: boolean): void {
        usePanelStore.setState({
          panelsById: { "t-1": { id: "t-1", kind: "terminal", isInputLocked } as never },
        });
      }

      afterEach(() => {
        usePanelStore.setState({ panelsById: {} });
      });

      it("refuses before anything is generated, and announces nothing", async () => {
        setLocked(true);
        const { run } = setupActions();

        const attempt = run(
          "copyTree.injectToTerminal",
          { terminalId: "t-1" },
          { activeWorktreeId: "wt-active" }
        );

        await expect(attempt).rejects.toBeInstanceOf(UnactionableTargetError);
        await expect(attempt).rejects.toThrow(/input is locked/);
        expect(copyTreeClientMock.injectToTerminal).not.toHaveBeenCalled();
        expect(notifyMock).not.toHaveBeenCalled();
      });

      it("stops a run locked mid-flight and reports the stop, never success", async () => {
        setLocked(false);
        let reply!: (value: { content: string; fileCount: number; error?: string }) => void;
        copyTreeClientMock.injectToTerminal.mockReturnValueOnce(
          new Promise((resolve) => {
            reply = resolve;
          })
        );
        const { run } = setupActions();

        const attempt = run(
          "copyTree.injectToTerminal",
          { terminalId: "t-1" },
          { activeWorktreeId: "wt-active" }
        );
        await vi.waitFor(() => expect(copyTreeClientMock.injectToTerminal).toHaveBeenCalled());
        setLocked(true);
        const injectionId = copyTreeClientMock.injectToTerminal.mock.calls[0]?.[3];
        expect(copyTreeClientMock.cancel).toHaveBeenCalledWith(injectionId, "input-locked");
        const stopped = "Injection stopped: the terminal's input was locked";
        reply({ content: "", fileCount: 0, error: stopped });

        await expect(attempt).rejects.toThrow(stopped);
        expect(notifyMock).not.toHaveBeenCalled();
      });
    });

    it("reports only the counts — the context went to the terminal, not the result", async () => {
      const { run } = setupActions();
      await expect(
        run("copyTree.injectToTerminal", { terminalId: "t-1" }, { activeWorktreeId: "wt-active" })
      ).resolves.toEqual({ fileCount: 3, stats: { totalSize: 4096, duration: 12 } });
    });

    it("throws on a failure instead of returning it as success data", async () => {
      const { run } = setupActions();
      copyTreeClientMock.injectToTerminal.mockResolvedValueOnce({
        content: "",
        fileCount: 0,
        error: "Terminal closed during injection",
      });
      await expect(
        run("copyTree.injectToTerminal", { terminalId: "t-1" }, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow("Terminal closed during injection");
    });

    it("announces the injection in terminal wording, never clipboard wording", async () => {
      // The bundle streams into a PTY and never reaches the clipboard, so the
      // default "copied … to clipboard" phrasing would be plainly false (#11735).
      const { run } = setupActions();
      await run(
        "copyTree.injectToTerminal",
        { terminalId: "t-1", options: { format: "xml" } },
        { activeWorktreeId: "wt-active" }
      );
      expect(notifyMock).toHaveBeenCalledTimes(1);
      const payload = notifyMock.mock.calls[0]?.[0] as { message: string; type: string };
      expect(payload.type).toBe("success");
      expect(payload.message).toBe("Injected 3 files (4 KB) as XML into terminal");
      expect(payload.message).not.toContain("clipboard");
    });

    it("never announces an injection that failed", async () => {
      const { run } = setupActions();
      copyTreeClientMock.injectToTerminal.mockResolvedValueOnce({
        content: "",
        fileCount: 0,
        error: "Terminal closed during injection",
      });
      await expect(
        run("copyTree.injectToTerminal", { terminalId: "t-1" }, { activeWorktreeId: "wt-active" })
      ).rejects.toThrow();
      expect(notifyMock).not.toHaveBeenCalled();
    });
  });

  describe("copyTree completion toasts share one contract", () => {
    // Each action needs its own rate-limit bucket: notify() falls back to
    // `type` when none is set, which would pool all three with every other
    // success toast in the app and let an unrelated burst swallow the message.
    const CASES = [
      ["copyTree.generate", undefined, { eventKind: "agent", worktreeId: "wt-active" }],
      ["copyTree.generateAndCopyFile", undefined, { eventKind: "agent", worktreeId: "wt-active" }],
      [
        "copyTree.injectToTerminal",
        { terminalId: "t-1" },
        { eventKind: "agent", worktreeId: "wt-active", panelId: "t-1" },
      ],
    ] as const;

    it("gives each action a distinct bucket that is not the shared fallback", async () => {
      const keys: string[] = [];
      for (const [actionId, args] of CASES) {
        notifyMock.mockClear();
        const { run } = setupActions();
        await run(actionId, args, { activeWorktreeId: "wt-active" });
        const payload = notifyMock.mock.calls[0]?.[0] as { rateLimitKey?: string; type: string };
        expect(payload.rateLimitKey).toBeTruthy();
        expect(payload.rateLimitKey).not.toBe(payload.type);
        keys.push(payload.rateLimitKey!);
      }
      expect(new Set(keys).size).toBe(CASES.length);
    });

    it("addresses every toast to the worktree the bundle was read from", async () => {
      for (const [actionId, args, context] of CASES) {
        notifyMock.mockClear();
        const { run } = setupActions();
        await run(actionId, args, { activeWorktreeId: "wt-active" });
        // `context` is a plain object, so this compares by deep equality.
        expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ context }));
      }
    });
  });

  /**
   * The optional run name an MCP caller can attach (#11734).
   *
   * Table-driven over all three tools because the field is declared three times
   * against two different schema builders, and a plain zod object *strips* an
   * undeclared key rather than rejecting it — a tool that was missed would keep
   * passing every other assertion here while silently discarding the name.
   */
  describe("copyTree run name", () => {
    const RAW_NAME = "  Auth flow context  ";

    // The FULL expected client tuple, not just the trailing slot. Asserting only
    // the last argument would still pass if `source` were dropped and the name
    // slid into its place — losing attribution silently. Both are strings, so
    // nothing upstream of this catches that swap.
    const CASES = [
      {
        id: "copyTree.generate",
        mock: copyTreeClientMock.generate,
        args: {} as Record<string, unknown>,
        base: "Context generated",
        call: ["wt-active", undefined, undefined, "unknown", RAW_NAME],
      },
      {
        id: "copyTree.generateAndCopyFile",
        mock: copyTreeClientMock.generateAndCopyFile,
        args: {} as Record<string, unknown>,
        base: "Context copied",
        call: ["wt-active", undefined, "unknown", RAW_NAME],
      },
      {
        id: "copyTree.injectToTerminal",
        mock: copyTreeClientMock.injectToTerminal,
        args: { terminalId: "t-1" },
        base: "Context injected",
        call: ["t-1", "wt-active", undefined, expect.any(String), "unknown", RAW_NAME],
      },
    ];

    // Parsed rather than asserted, matching schemaDescriptions.test.ts: a cast
    // would declare the shape true, while a parse makes a conversion that
    // stopped returning it fail here instead of yielding `undefined` silently.
    const EmittedName = z.object({
      properties: z
        .object({
          name: z.object({ type: z.string().optional(), description: z.string().optional() }),
        })
        .optional(),
      required: z.array(z.string()).optional(),
    });

    const NotifyPayload = z.object({ title: z.string() });

    const titleOf = (): string => NotifyPayload.parse(notifyMock.mock.calls[0]?.[0]).title;

    /**
     * The `name` property as an MCP client actually receives it.
     *
     * Goes through the real conversion, matching ActionService.computeSchemas:
     * a `.describe()` attached to the wrong link in a zod chain is dropped by
     * toJSONSchema without error, so reading `.description` off the zod object
     * would assert text that is never sent.
     */
    const emitName = (id: string): { type?: string; description?: string } => {
      const schema = setupActions().getDef(id).argsSchema;
      const emitted = EmittedName.parse(
        z.toJSONSchema(schema!, {
          io: "input",
          unrepresentable: "any",
          reused: "inline",
          cycles: "ref",
          target: "draft-2020-12",
        })
      );
      expect(emitted.required ?? []).not.toContain("name");
      // `properties.name` is required by the schema above, so a tool that never
      // advertised the field fails in the parse rather than here.
      return emitted.properties!.name;
    };

    it.each(CASES)("$id advertises name as an optional described string", ({ id }) => {
      const emitted = emitName(id);
      expect(emitted.type).toBe("string");
      // Only that SOME text survived the conversion. Asserting the wording
      // would copy a literal out of the source and break on a harmless reword;
      // the failure worth catching is the silent one, where the text is dropped
      // in transit and the field ships as an unexplained free-text string.
      expect(emitted.description).toBeTruthy();
    });

    it("advertises one identical name description across all three tools", () => {
      // The real invariant behind the wording: all three read from a single
      // field constant, so a tool that drifted to its own reworded copy — the
      // way three hand-written descriptions inevitably do — fails here without
      // pinning what the text actually says.
      const descriptions = CASES.map(({ id }) => emitName(id).description);
      expect(new Set(descriptions).size).toBe(1);
    });

    it.each(CASES)("$id survives the schema transform rather than being stripped", ({ id }) => {
      const schema = setupActions().getDef(id).argsSchema;
      // Asserting the parsed OUTPUT, not `.success`: zod strips unknown keys and
      // still reports success, so a success-only check passes on a dropped field.
      const parsed = z
        .object({ name: z.string().optional() })
        .parse(schema!.parse({ worktreeId: "wt-1", terminalId: "t-1", name: "Auth flow" }));
      expect(parsed.name).toBe("Auth flow");
    });

    it.each(CASES)(
      "$id forwards the raw name in the slot after the source",
      async ({ id, mock, args, call }) => {
        const { run } = setupActions();
        // Untrimmed: the client and IPC layers forward verbatim so that
        // resolveCopyTreeRunName stays the single normalization seam.
        await run(id, { ...args, name: RAW_NAME }, { activeWorktreeId: "wt-active" });

        expect(mock.mock.calls[0]).toEqual(call);
      }
    );

    it.each(CASES)(
      "$id labels its completion with the supplied name",
      async ({ id, args, base }) => {
        const { run } = setupActions();
        await run(id, { ...args, name: RAW_NAME }, { activeWorktreeId: "wt-active" });

        // Trimmed for display even though it is forwarded raw — the label the
        // user reads must match the one the history stores.
        expect(titleOf()).toBe(`${base} — Auth flow context`);
      }
    );

    it.each(CASES)("$id truncates a long name to the stored length", async ({ id, args, base }) => {
      const { run } = setupActions();
      await run(id, { ...args, name: "y".repeat(500) }, { activeWorktreeId: "wt-active" });

      const label = titleOf().slice(base.length + 3);
      expect(label.length).toBe(COPY_TREE_HISTORY_NAME_MAX_LENGTH);
      expect(label.endsWith("…")).toBe(true);
    });

    it.each(CASES)(
      "$id leaves its title untouched when no name is supplied",
      async ({ id, args, base }) => {
        const { run } = setupActions();
        await run(id, args, { activeWorktreeId: "wt-active" });

        // The derived fallback is deliberately NOT shown: it exists so every
        // history row has a label, and appending it here would read as noise on
        // an unnarrowed run ("Context copied — Full context"). This is also what
        // keeps every pre-existing caller's title byte-identical.
        expect(titleOf()).toBe(base);
      }
    );

    it.each(CASES)("$id treats a blank name as no name at all", async ({ id, args, base }) => {
      const { run } = setupActions();
      await run(id, { ...args, name: "   " }, { activeWorktreeId: "wt-active" });

      expect(titleOf()).toBe(base);
    });

    it.each(CASES)(
      "$id never derives a label from the options it was given",
      async ({ id, args, base }) => {
        const { run } = setupActions();
        await run(
          id,
          { ...args, options: { scopePaths: ["src/auth"] } },
          { activeWorktreeId: "wt-active" }
        );

        // deriveCopyTreeRunName returns "auth" for this selection — a bare
        // basename, which is exactly the kind of fallback that reads as a
        // riddle in a headline. The exact match below already excludes it.
        expect(titleOf()).toBe(base);
      }
    );
  });

  // #11731. An empty bundle used to arrive as `noFilesMatched: true` and nothing
  // else, so a caller that had passed a bare directory could not tell which of
  // its fields to correct. All three actions project the same stats, and all
  // three are the MCP surface a caller hits, so a hint on one of them is a hint
  // two thirds of callers never see.
  describe("empty-result attribution across the copyTree actions", () => {
    const EMPTY_RUN = {
      content: "",
      fileCount: 0,
      filePath: "/tmp/daintree-context/repo-main-x.xml",
      outputBytes: 460,
      stats: {
        totalSize: 0,
        duration: 1800,
        noFilesMatched: true,
        unmatchedSelector: "includePaths" as const,
        // Present on the IPC result, and deliberately NOT forwarded: the
        // per-reason breakdown is the bulk #11528 took off this surface, and
        // `unmatchedSelector` exists so a caller never needs it.
        excluded: { total: 42, byReason: { filterPattern: 42 } },
      },
    };

    const CASES = [
      { id: "copyTree.generate", mock: copyTreeClientMock.generate, args: undefined },
      {
        id: "copyTree.generateAndCopyFile",
        mock: copyTreeClientMock.generateAndCopyFile,
        args: { worktreeId: "wt-active" },
      },
      {
        id: "copyTree.injectToTerminal",
        mock: copyTreeClientMock.injectToTerminal,
        args: { terminalId: "t-1" },
      },
    ];

    it.each(CASES)(
      "$id names the selector that missed and drops the breakdown",
      async ({ id, mock, args }) => {
        const { run, getDef } = setupActions();
        mock.mockResolvedValueOnce({ ...EMPTY_RUN });

        const result = (await run(id, args, { activeWorktreeId: "wt-active" })) as {
          stats?: Record<string, unknown>;
        };

        expect(result.stats).toMatchObject({
          noFilesMatched: true,
          unmatchedSelector: "includePaths",
        });
        expect(result.stats).not.toHaveProperty("excluded");

        // Parsed through the action's own resultSchema, not just inspected:
        // dispatch parses results (#11539), so a field the projection returns but
        // the schema never declared is a field the caller is never sent — and an
        // enum out of step with the shared tuple would fail the call outright.
        const resultSchema = getDef(id).resultSchema;
        expect(resultSchema).toBeDefined();
        expect(resultSchema?.parse(result)).toMatchObject({
          stats: { unmatchedSelector: "includePaths" },
        });
      }
    );

    it("omits the hint entirely when nothing was to blame", async () => {
      const { run } = setupActions();
      copyTreeClientMock.generate.mockResolvedValueOnce({
        ...EMPTY_RUN,
        stats: { totalSize: 0, duration: 1800, noFilesMatched: true },
      });

      const result = (await run("copyTree.generate", undefined, {
        activeWorktreeId: "wt-active",
      })) as { stats?: Record<string, unknown> };

      // Absent rather than null: an empty scope or an empty worktree has no
      // selector at fault, and a present-but-empty field reads as one.
      expect(result.stats).not.toHaveProperty("unmatchedSelector");
      expect(result.stats).toMatchObject({ noFilesMatched: true });
    });

    it("still announces an empty bundle, reporting the zero rather than going quiet", async () => {
      // `noFilesMatched` is a valid outcome, not a failure — the file exists and
      // the caller is holding a path to it. Staying silent here would be the
      // worse half of both worlds: the run happened, the user saw nothing, and
      // the count that would have told them the curation missed is the one
      // thing suppressed. Distinct from the failure cases above, which announce
      // nothing precisely because no bundle landed.
      const seen: CopyTreeCompletionNotice[] = [];
      const restore = registerCopyTreeNoticePresenter((notice) => {
        seen.push(notice);
        return true;
      });
      try {
        const { run } = setupActions();
        copyTreeClientMock.generate.mockResolvedValueOnce({
          ...EMPTY_RUN,
          stats: { totalSize: 0, duration: 1800, noFilesMatched: true },
        });
        await run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" });
      } finally {
        restore();
        _resetCopyTreeNoticePresenterForTest();
      }

      expect(seen).toHaveLength(1);
      expect(seen[0]?.message).toMatch(/\b0 files\b/);
      expect(seen[0]?.message).toMatch(/temporary file/i);
    });

    it.each(COPY_TREE_UNMATCHED_SELECTORS)(
      "carries %s through dispatch's result parse",
      async (selector) => {
        // Every member, not just the one the service happens to emit most often:
        // dispatch parses results against `resultSchema` (#11539), so a schema
        // narrower than the shared tuple turns a correct diagnostic into a
        // RESULT_VALIDATION_ERROR that destroys the whole call.
        const { run, getDef } = setupActions();
        copyTreeClientMock.generate.mockResolvedValueOnce({
          ...EMPTY_RUN,
          stats: { ...EMPTY_RUN.stats, unmatchedSelector: selector },
        });

        const result = await run("copyTree.generate", undefined, { activeWorktreeId: "wt-active" });

        expect(getDef("copyTree.generate").resultSchema?.parse(result)).toMatchObject({
          stats: { unmatchedSelector: selector },
        });
      }
    );

    it.each(CASES)("$id advertises the hint on the wire, not just in its return", ({ id }) => {
      // The projection returning a field and the MCP client being TOLD about it
      // are different surfaces: `computeSchemas` converts `resultSchema` in
      // output mode, and a description attached to the wrong link in a zod
      // chain is dropped there silently. Same conversion, same options.
      const { getDef } = setupActions();
      const def = getDef(id);
      expect(def.mcpOutputSchema).toBe(true);

      const emitted = z.toJSONSchema(def.resultSchema as z.ZodType, {
        io: "output",
        unrepresentable: "any",
        reused: "inline",
        cycles: "ref",
        target: "draft-2020-12",
      }) as {
        properties?: {
          stats?: {
            properties?: { unmatchedSelector?: { enum?: string[]; description?: string } };
          };
        };
      };

      const advertised = emitted.properties?.stats?.properties?.unmatchedSelector;
      // Derived from the shared tuple rather than a copied literal: a member
      // added there and left out of the wire enum fails here.
      expect(advertised?.enum).toEqual([...COPY_TREE_UNMATCHED_SELECTORS]);
      // The value alone is not actionable — the remedy is the point.
      expect(advertised?.description ?? "").toMatch(/scopePaths/);
    });
  });
});
