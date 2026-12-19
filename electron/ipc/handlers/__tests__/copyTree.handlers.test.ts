vi.mock("../../../utils/clipboardAccess.js", () => ({
  writeClipboardFileFormat: clipboardMock.writeBuffer,
}));
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import nodeFs from "fs/promises";
import nodeOs from "os";
import nodePath from "path";

const ipcMainMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}));

const clipboardMock = vi.hoisted(() => ({
  writeBuffer: vi.fn(),
  writeText: vi.fn(),
}));

const projectStoreMock = vi.hoisted(() => ({
  getCurrentProjectId: vi.fn<() => string | null>(() => null),
  // `path` is load-bearing, not decoration: the worktree lookup selects a
  // workspace host by the sender project's path (#11751), so a row without one
  // would resolve no worktrees at all.
  getProjectById: vi.fn<(projectId: string) => { id: string; path: string; status: string } | null>(
    () => null
  ),
  getProjectSettings: vi.fn<(projectId: string) => Promise<unknown>>(),
}));

/** Structural stand-in for ProjectViewManager — only the binding lookup is read. */
interface TestProjectViewManager {
  getProjectIdForWebContents: (webContentsId: number) => string | null;
}

const browserWindowMock = vi.hoisted(() => ({
  fromWebContents: vi.fn<
    () => { id: number; isDestroyed: () => boolean; webContents?: unknown } | null
  >(() => null),
  getAllWindows: vi.fn(() => []),
}));

// windowRef holds the process-global ProjectViewManager that typedHandleWithContext
// reads to populate ctx.projectId. Mocked so a test can point it at the WRONG
// project and prove the handlers resolve settings from the sender's window instead.
const windowRefMock = vi.hoisted(() => ({
  getProjectViewManager: vi.fn<() => TestProjectViewManager | null>(() => null),
}));

vi.mock("electron", () => ({
  ipcMain: ipcMainMock,
  clipboard: clipboardMock,
  BrowserWindow: browserWindowMock,
}));

vi.mock("../../../services/ProjectStore.js", () => ({
  projectStore: projectStoreMock,
}));

// Typed to the production signature so a parameter change fails at compile time
// rather than silently leaving the assertions below asserting the wrong shape.
const copyTreeHistoryMock = vi.hoisted(() => ({
  recordCopyTreeRun:
    vi.fn<
      (
        projectId: string | null,
        input: import("../../../../shared/types/ipc/copyTreeHistory.js").CopyTreeHistoryAppendInput
      ) => Promise<void>
    >(),
}));

vi.mock("../../../services/copyTreeHistoryService.js", () => copyTreeHistoryMock);

const scratchStoreMock = vi.hoisted(() => ({
  getScratchById: vi.fn<(id: string) => { id: string; path: string } | undefined>(() => undefined),
}));

vi.mock("../../../services/ScratchStore.js", () => ({ scratchStore: scratchStoreMock }));

const rootCopyMock = vi.hoisted(() => ({
  generateWorkspaceRootContext: vi.fn(),
  cancelAllWorkspaceRootContext: vi.fn(),
}));

vi.mock("../../../services/workspaceRootCopyTree.js", () => rootCopyMock);

vi.mock("../../../window/windowRef.js", () => ({
  getProjectViewManager: windowRefMock.getProjectViewManager,
  setProjectViewManager: vi.fn(),
  getWindowRegistry: vi.fn(() => null),
  setWindowRegistry: vi.fn(),
  getMainWindow: vi.fn(() => null),
  setMainWindow: vi.fn(),
}));

import type { CopyTreeHistoryAppendInput } from "../../../../shared/types/ipc/copyTreeHistory.js";
import type { TerminalInfoPayload } from "../../../../shared/types/ipc/terminal.js";
import { CHANNELS } from "../../channels.js";
import {
  OperationRegistry,
  _resetOperationRegistryForTest,
} from "../../../services/operations/index.js";
import type { OperationsEvent } from "../../../../shared/types/ipc/operations.js";
import { _resetRateLimitQueuesForTest } from "../../utils.js";
import { getIpcDispatcher } from "../../dispatcher.js";
import { wrapSuccess } from "../../../../shared/utils/ipcErrorSerialization.js";
import type { ClientEndpoint } from "../../endpoint.js";
import { _resetRemoteServicesForTest, registerRemoteService } from "../../../remote/runtime.js";
import { contextDir, _resetReservedPathsForTests } from "../../../services/copyTreeOutputFile.js";
import {
  disposeLifecycleLedger,
  getLifecycleLedger,
} from "../../../services/pty/lifecycleLedger.js";
import { events } from "../../../services/events.js";
import { contextInjectionTracker } from "../../../services/ContextInjectionTracker.js";
import { _resetDriveLeaseServiceForTesting } from "../../../services/DriveLeaseService.js";
import type {
  CopyTreeOperationOwner,
  CopyTreeOwnerPredicate,
} from "../../../services/copyTreeOperationOwner.js";
import {
  registerCopyTreeHandlers,
  mergeCopyTreeOptions,
  buildRemoteComputeBlock,
  escapeXml,
  nextChunkBoundary,
  judgePasteDestination,
} from "../copyTree.js";

function getInvokeHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const call = (ipcMainMock.handle as Mock).mock.calls.find(
    ([registered]) => registered === channel
  );
  if (!call) {
    throw new Error(`No handler registered for channel: ${channel}`);
  }
  return call[1] as (...args: unknown[]) => Promise<unknown>;
}

/** What the host reports for an agent whose prompt takes a bracketed paste. */
const PASTE_READY_AGENT = { hasPty: true, detectedAgentId: "claude", bracketedPasteMode: true };

describe("copyTree handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks resets call history but keeps implementations/return values,
    // so restore the no-window / no-PVM baseline each test.
    browserWindowMock.fromWebContents.mockReturnValue(null);
    windowRefMock.getProjectViewManager.mockReturnValue(null);
    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    projectStoreMock.getProjectById.mockReturnValue(null);
    projectStoreMock.getProjectSettings.mockReset();
    registerCopyTreeHandlers({
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn(),
        },
      },
      ptyClient: {
        hasTerminal: vi.fn(() => false),
        write: vi.fn(),
      },
      worktreeService: undefined,
    } as never);
  });

  const mockEvent = { sender: { id: 1 } } as never;

  it("returns validation errors instead of throwing for invalid generate payloads", async () => {
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await expect(handler(mockEvent, null as never)).resolves.toEqual(
      expect.objectContaining({
        error: expect.stringMatching(/^Invalid payload$/),
      })
    );
  });

  it("returns validation errors instead of throwing for invalid generate-and-copy payloads", async () => {
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE);

    await expect(handler(mockEvent, null as never)).resolves.toEqual(
      expect.objectContaining({
        error: expect.stringMatching(/^Invalid payload$/),
      })
    );
  });

  it("returns validation errors instead of throwing for invalid inject payloads", async () => {
    const handler = getInvokeHandler(CHANNELS.COPYTREE_INJECT);

    await expect(handler(mockEvent, null as never)).resolves.toEqual(
      expect.objectContaining({
        error: expect.stringMatching(/^Invalid payload$/),
      })
    );
  });

  it("returns validation errors instead of throwing for invalid test-config payloads", async () => {
    const handler = getInvokeHandler(CHANNELS.COPYTREE_TEST_CONFIG);

    await expect(handler(mockEvent, null as never)).resolves.toEqual(
      expect.objectContaining({
        error: expect.stringMatching(/^Invalid payload$/),
      })
    );
  });

  it("accepts sarif format in generate payload", async () => {
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await expect(
      handler(mockEvent, {
        worktreeId: "wt-1",
        options: { format: "sarif" },
      })
    ).resolves.toEqual(
      expect.objectContaining({
        error: expect.not.stringContaining("Invalid payload"),
      })
    );
  });

  it("throws a sanitized ValidationError without Zod detail for invalid file tree requests", async () => {
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GET_FILE_TREE);

    // copyTree channels share the "fileOps" rate-limit bucket; earlier handler
    // calls in this suite exhaust the window. Advance past it so the rate
    // limiter doesn't preempt the validation path under test.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(11_000);
      await expect(handler(mockEvent, null as never)).rejects.toThrow(
        `IPC validation failed: ${CHANNELS.COPYTREE_GET_FILE_TREE}`
      );
    } finally {
      vi.useRealTimers();
    }
  });

  describe("test-config merge integration", () => {
    const projectSettingsFixture = {
      excludedPaths: [],
      copyTreeSettings: { maxContextSize: 9999, alwaysInclude: ["*.md"] },
    };

    function registerWithWorktreeService() {
      const testConfig = vi.fn().mockResolvedValue({
        includedFiles: 1,
        includedSize: 1,
      });
      // Re-register so the channel resolves to a handler whose worktreeService
      // is live; clear ipcMain.handle first so getInvokeHandler finds this one.
      ipcMainMock.handle.mockClear();
      registerCopyTreeHandlers({
        mainWindow: {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false, send: vi.fn() },
        },
        ptyClient: { hasTerminal: vi.fn(() => false), write: vi.fn() },
        worktreeService: {
          getAllStatesForProjectAsync: vi.fn().mockResolvedValue([{ id: "wt-1", path: "/wt-1" }]),
          testConfig,
        },
      } as never);
      projectStoreMock.getCurrentProjectId.mockReturnValue("proj-1" as never);
      projectStoreMock.getProjectById.mockReturnValue({
        id: "proj-1",
        path: "/proj-1",
        status: "active",
      });
      projectStoreMock.getProjectSettings.mockResolvedValue(projectSettingsFixture as never);
      return testConfig;
    }

    async function invokeTestConfig(options: unknown) {
      const handler = getInvokeHandler(CHANNELS.COPYTREE_TEST_CONFIG);
      vi.useFakeTimers();
      try {
        vi.advanceTimersByTime(11_000);
        await handler(mockEvent, { worktreeId: "wt-1", options });
      } finally {
        vi.useRealTimers();
      }
    }

    it("does not back-fill saved settings over null-cleared fields", async () => {
      const testConfig = registerWithWorktreeService();

      await invokeTestConfig({ maxTotalSize: null, always: null });

      const [, mergedOptions] = testConfig.mock.calls[0];
      expect("maxTotalSize" in mergedOptions).toBe(false);
      expect("always" in mergedOptions).toBe(false);
    });
  });

  describe("get-file-tree merge integration", () => {
    const projectSettingsFixture = {
      excludedPaths: ["vendor/**"],
      copyTreeSettings: { maxContextSize: 4242, alwaysInclude: ["*.md"] },
    };

    function registerWithFileTree() {
      const getContextFileTree = vi.fn().mockResolvedValue([]);
      const getFileTree = vi.fn().mockResolvedValue([]);
      ipcMainMock.handle.mockClear();
      registerCopyTreeHandlers({
        mainWindow: {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false, send: vi.fn() },
        },
        ptyClient: { hasTerminal: vi.fn(() => false), write: vi.fn() },
        worktreeService: {
          getAllStatesForProjectAsync: vi.fn().mockResolvedValue([{ id: "wt-1", path: "/wt-1" }]),
          getContextFileTree,
          getFileTree,
        },
      } as never);
      projectStoreMock.getCurrentProjectId.mockReturnValue("proj-1" as never);
      projectStoreMock.getProjectById.mockReturnValue({
        id: "proj-1",
        path: "/proj-1",
        status: "active",
      });
      projectStoreMock.getProjectSettings.mockResolvedValue(projectSettingsFixture as never);
      return { getContextFileTree, getFileTree };
    }

    async function invokeGetFileTree(payload: Record<string, unknown>) {
      const handler = getInvokeHandler(CHANNELS.COPYTREE_GET_FILE_TREE);
      _resetRateLimitQueuesForTest();
      return handler(mockEvent, { worktreeId: "wt-1", ...payload });
    }

    it("answers from the context listing, never the raw one", async () => {
      // The raw listing returns every entry, `.git` and gitignored folders
      // included. Routing the picker there is the leak this channel must not
      // reintroduce (#11439).
      const { getContextFileTree, getFileTree } = registerWithFileTree();

      await invokeGetFileTree({ dirPath: "src" });

      expect(getContextFileTree).toHaveBeenCalledTimes(1);
      expect(getFileTree).not.toHaveBeenCalled();
      expect(getContextFileTree.mock.calls[0][0]).toBe("/wt-1");
      expect(getContextFileTree.mock.calls[0][1]).toBe("src");
    });

    it("forwards the opt-in for excluded entries", async () => {
      const { getContextFileTree } = registerWithFileTree();

      await invokeGetFileTree({ includeExcluded: true });

      expect(getContextFileTree.mock.calls[0][3]).toBe(true);
    });

    it("rejects a dirPath that escapes the worktree", async () => {
      const { getContextFileTree } = registerWithFileTree();

      await expect(invokeGetFileTree({ dirPath: "../outside" })).rejects.toThrow(
        "cannot traverse outside worktree root"
      );
      expect(getContextFileTree).not.toHaveBeenCalled();
    });

    it("rejects an absolute dirPath", async () => {
      const { getContextFileTree } = registerWithFileTree();

      await expect(invokeGetFileTree({ dirPath: "/etc" })).rejects.toThrow(
        "dirPath must be a relative path"
      );
      expect(getContextFileTree).not.toHaveBeenCalled();
    });

    it("rejects a traversal segment buried mid-path", async () => {
      const { getContextFileTree } = registerWithFileTree();

      await expect(invokeGetFileTree({ dirPath: "src/../../etc" })).rejects.toThrow(
        "cannot traverse outside worktree root"
      );
      expect(getContextFileTree).not.toHaveBeenCalled();
    });

    it("allows a directory whose name merely begins with dots", async () => {
      // `..cache` is a legal directory name; only a `..` path segment traverses.
      const { getContextFileTree } = registerWithFileTree();

      await invokeGetFileTree({ dirPath: "..cache" });

      expect(getContextFileTree.mock.calls[0][1]).toBe("..cache");
    });
  });

  describe("project-scoped settings resolution", () => {
    const SENDER_WINDOW_ID = 42;
    const SENDER_PROJECT = "proj-sender";
    const GLOBAL_PROJECT = "proj-global";

    const projectPathFor = (projectId: string) => `/repos/${projectId}`;
    /**
     * A worktree only that project owns. Real worktree ids are normalized
     * absolute paths, so they never collide across projects — that uniqueness
     * is what lets a cross-project lookup be caught (#11751).
     */
    const ownWorktreeIdFor = (projectId: string) => `${projectPathFor(projectId)}/own-wt`;

    /**
     * Every project also answers for the shared `wt-1` fixture the merge cases
     * request, at its own path, so those cases keep exercising the merge rather
     * than tripping the worktree guard.
     */
    const worktreesFor = (projectId: string) => [
      { id: "wt-1", path: `${projectPathFor(projectId)}/wt-1` },
      { id: ownWorktreeIdFor(projectId), path: `${projectPathFor(projectId)}/own-wt` },
    ];

    // copyTree channels share one rate-limit bucket, and earlier tests in this
    // file exhaust it. Clear the bucket instead of advancing fake timers: each
    // vi.useFakeTimers() re-seeds from the real clock, so a fixed advance keeps
    // landing every call in the same window rather than moving past it.
    beforeEach(() => {
      _resetRateLimitQueuesForTest();
    });

    const senderSettings = {
      excludedPaths: ["sender-only/**"],
      copyTreeSettings: { maxContextSize: 1111, alwaysInclude: ["SENDER.md"] },
    };
    const globalSettings = {
      excludedPaths: ["global-only/**"],
      copyTreeSettings: { maxContextSize: 2222, alwaysInclude: ["GLOBAL.md"] },
    };

    function makePvm(boundProjectId: string | null): TestProjectViewManager {
      return { getProjectIdForWebContents: vi.fn(() => boundProjectId) };
    }

    // Aim every process-global "current project" source at GLOBAL_PROJECT, so a
    // handler that reads any of them (the #11103 bug, or a naive ctx.projectId
    // fix — ctx.projectId is derived from the windowRef global) resolves the
    // wrong project and fails the assertions.
    function aimGlobalSourcesAtGlobalProject() {
      windowRefMock.getProjectViewManager.mockReturnValue(makePvm(GLOBAL_PROJECT));
      projectStoreMock.getCurrentProjectId.mockReturnValue(GLOBAL_PROJECT);
    }

    function registerWithScope(options: {
      windowScopedPvm?: TestProjectViewManager;
      depsPvm?: TestProjectViewManager;
      withSenderWindow?: boolean;
      /** Runs when the handler awaits the workspace, i.e. mid-request. */
      onWorkspaceCall?: () => void;
    }) {
      const testConfig = vi.fn().mockResolvedValue({
        includedFiles: 1,
        includedSize: 1,
      });
      const generateContext = vi.fn().mockResolvedValue({ content: "", fileCount: 1 });
      const getContextFileTree = vi.fn().mockResolvedValue([]);
      // The window-scoped read answers for whatever project the window shows —
      // GLOBAL_PROJECT throughout this block. Kept mocked, and kept returning a
      // usable list, so a handler that regressed to it would *pass* its lookup
      // and be caught by the explicit "never called" assertions rather than by
      // an incidental crash.
      const getAllStatesAsync = vi.fn(async () => worktreesFor(GLOBAL_PROJECT));
      const getAllStatesForProjectAsync = vi.fn(
        async (projectPath: string, expectedProjectId: string) => {
          options.onWorkspaceCall?.();
          // Mirrors the production guard: the path selects the host, the id
          // authorizes it, and a mismatch resolves nothing.
          return projectPath === projectPathFor(expectedProjectId)
            ? worktreesFor(expectedProjectId)
            : [];
        }
      );

      if (options.withSenderWindow !== false) {
        browserWindowMock.fromWebContents.mockReturnValue({
          id: SENDER_WINDOW_ID,
          isDestroyed: () => false,
        });
      }

      projectStoreMock.getProjectById.mockImplementation((projectId) => ({
        id: projectId,
        path: projectPathFor(projectId),
        status: "active",
      }));
      projectStoreMock.getProjectSettings.mockImplementation(async (projectId) =>
        projectId === SENDER_PROJECT ? senderSettings : globalSettings
      );

      ipcMainMock.handle.mockClear();
      registerCopyTreeHandlers({
        mainWindow: {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false, send: vi.fn() },
        },
        ptyClient: {
          hasTerminal: vi.fn(() => true),
          isAssistantTerminal: vi.fn(() => false),
          getTerminalInfo: vi.fn(async () => PASTE_READY_AGENT),
          write: vi.fn(),
        },
        worktreeService: {
          // Kept mocked so the assertions can prove it is never consulted: a
          // window-scoped read answers for whatever project the window shows,
          // which is the bug (#11751).
          getAllStatesAsync,
          getAllStatesForProjectAsync,
          testConfig,
          generateContext,
          getContextFileTree,
        },
        windowRegistry: options.windowScopedPvm
          ? {
              getByWindowId: (windowId: number) =>
                windowId === SENDER_WINDOW_ID
                  ? { services: { projectViewManager: options.windowScopedPvm } }
                  : undefined,
            }
          : undefined,
        projectViewManager: options.depsPvm,
      } as never);

      return {
        testConfig,
        generateContext,
        getContextFileTree,
        getAllStatesAsync,
        getAllStatesForProjectAsync,
      };
    }

    /**
     * Every handler that merges project settings, with the seam it hands the
     * merged options to and the argument position they land in. All cases run
     * against all of them so a regression in one call site can't hide behind the
     * others — picking the wrong project's settings is this code's recurring bug
     * (#11103, #6015), and for the file tree it would put the picker and the
     * bundle back on different settings (#11439).
     */
    const SCOPED_CALL_SITES = [
      {
        channel: CHANNELS.COPYTREE_TEST_CONFIG,
        seam: "testConfig" as const,
        payload: {},
        optionsArgIndex: 1,
        acceptsRuntimeOptions: true,
        refusalMode: "return" as const,
      },
      {
        channel: CHANNELS.COPYTREE_GENERATE,
        seam: "generateContext" as const,
        payload: {},
        optionsArgIndex: 1,
        acceptsRuntimeOptions: true,
        refusalMode: "return" as const,
      },
      {
        channel: CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE,
        seam: "generateContext" as const,
        payload: {},
        optionsArgIndex: 1,
        acceptsRuntimeOptions: true,
        refusalMode: "return" as const,
      },
      {
        channel: CHANNELS.COPYTREE_INJECT,
        seam: "generateContext" as const,
        payload: { terminalId: "term-1" },
        optionsArgIndex: 1,
        acceptsRuntimeOptions: true,
        refusalMode: "return" as const,
      },
      {
        // The listing takes no per-call options: it answers for the project's
        // merged settings alone so its whole-root dry run stays comparable with
        // the bundle it predicts (#11446).
        channel: CHANNELS.COPYTREE_GET_FILE_TREE,
        seam: "getContextFileTree" as const,
        payload: {},
        optionsArgIndex: 2,
        acceptsRuntimeOptions: false,
        // The listing is the one channel that rejects rather than resolving an
        // error field; its callers await a tree, not a result envelope.
        refusalMode: "throw" as const,
      },
    ];

    async function invoke(channel: string, extraPayload: Record<string, unknown>) {
      const handler = getInvokeHandler(channel);
      await handler(mockEvent, { worktreeId: "wt-1", options: {}, ...extraPayload });
    }

    /**
     * The message for a refused worktree, asserted through the shape that
     * channel is contracted to use: get-file-tree rejects, the other four
     * resolve with an `error` field. Asserting the shape rather than accepting
     * either is the point — a handler that started throwing where the renderer
     * expects a resolved `{ error }` would break every caller, so a helper that
     * normalized both would hide exactly the regression worth catching.
     */
    async function invokeExpectingRefusal(
      channel: string,
      refusalMode: "throw" | "return",
      extraPayload: Record<string, unknown>
    ): Promise<string | undefined> {
      const handler = getInvokeHandler(channel);
      const call = () => handler(mockEvent, { worktreeId: "wt-1", options: {}, ...extraPayload });

      if (refusalMode === "throw") {
        return await call().then(
          (result) => {
            throw new Error(
              `${channel} resolved with ${JSON.stringify(result)} but must reject on a refused worktree`
            );
          },
          (error: Error) => error.message
        );
      }

      const result = (await call()) as { error?: string } | undefined;
      return result?.error;
    }

    describe.each(SCOPED_CALL_SITES)(
      "$channel",
      ({ channel, seam, payload, optionsArgIndex, acceptsRuntimeOptions, refusalMode }) => {
        it("merges the sender window's project settings, not the globally current project's", async () => {
          aimGlobalSourcesAtGlobalProject();
          const seams = registerWithScope({
            windowScopedPvm: makePvm(SENDER_PROJECT),
            depsPvm: makePvm(GLOBAL_PROJECT),
          });

          await invoke(channel, payload);

          const mergedOptions = seams[seam].mock.calls[0][optionsArgIndex];
          expect(mergedOptions.maxTotalSize).toBe(senderSettings.copyTreeSettings.maxContextSize);
          expect(mergedOptions.maxTotalSize).not.toBe(
            globalSettings.copyTreeSettings.maxContextSize
          );
          expect(mergedOptions.always).toEqual(senderSettings.copyTreeSettings.alwaysInclude);
          expect(mergedOptions.exclude).toEqual(senderSettings.excludedPaths);
          expect(mergedOptions.exclude).not.toContain(globalSettings.excludedPaths[0]);
          expect(projectStoreMock.getProjectSettings).toHaveBeenCalledWith(SENDER_PROJECT);
          expect(projectStoreMock.getCurrentProjectId).not.toHaveBeenCalled();
        });

        it("refuses the request outright when the sender's view is unbound", async () => {
          aimGlobalSourcesAtGlobalProject();
          const depsPvm = makePvm(GLOBAL_PROJECT);
          const seams = registerWithScope({ windowScopedPvm: makePvm(null), depsPvm });

          const error = await invokeExpectingRefusal(channel, refusalMode, payload);

          // An unbound view names no project, and every copyTree channel makes
          // worktreeId mandatory — so there is nothing to resolve it against.
          // Before #11751 this ran to completion against whichever worktree the
          // *window* was showing, producing a bundle from a project the caller
          // never named and with none of its settings applied.
          expect(error).toBe("Worktree not found: wt-1");
          expect(seams[seam]).not.toHaveBeenCalled();
          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
          // Still the original guarantee: no global source may be consulted.
          expect(depsPvm.getProjectIdForWebContents).not.toHaveBeenCalled();
          expect(projectStoreMock.getProjectSettings).not.toHaveBeenCalled();
          expect(projectStoreMock.getCurrentProjectId).not.toHaveBeenCalled();
        });

        it("resolves the worktree in the sender's project, not the window's", async () => {
          aimGlobalSourcesAtGlobalProject();
          const seams = registerWithScope({
            windowScopedPvm: makePvm(SENDER_PROJECT),
            depsPvm: makePvm(GLOBAL_PROJECT),
          });

          await invoke(channel, payload);

          expect(seams.getAllStatesForProjectAsync).toHaveBeenCalledWith(
            projectPathFor(SENDER_PROJECT),
            SENDER_PROJECT
          );
          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
          // The path handed downstream is the sender project's copy of wt-1 —
          // proof the resolved snapshot, not just the lookup, came from A.
          expect(seams[seam].mock.calls[0][0]).toBe(`${projectPathFor(SENDER_PROJECT)}/wt-1`);
        });

        it("refuses a worktree that belongs to the window's project", async () => {
          aimGlobalSourcesAtGlobalProject();
          const seams = registerWithScope({
            windowScopedPvm: makePvm(SENDER_PROJECT),
            depsPvm: makePvm(GLOBAL_PROJECT),
          });

          // Worktree ids are normalized absolute paths, so a renderer can guess
          // a sibling project's. The window is showing GLOBAL_PROJECT, so the
          // pre-#11751 lookup would have found this and bundled its contents.
          const error = await invokeExpectingRefusal(channel, refusalMode, {
            ...payload,
            worktreeId: ownWorktreeIdFor(GLOBAL_PROJECT),
          });

          expect(error).toBe(`Worktree not found: ${ownWorktreeIdFor(GLOBAL_PROJECT)}`);
          expect(seams[seam]).not.toHaveBeenCalled();
          expect(seams.getAllStatesForProjectAsync).toHaveBeenCalledWith(
            projectPathFor(SENDER_PROJECT),
            SENDER_PROJECT
          );
          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
        });

        it("refuses a scratch sender, which has a workspace but no worktrees", async () => {
          aimGlobalSourcesAtGlobalProject();
          const seams = registerWithScope({
            windowScopedPvm: makePvm("scratch-1"),
            depsPvm: makePvm(GLOBAL_PROJECT),
          });
          // A scratch is a workspace id with no project row (#11484); scratch
          // switching never invokes the worktree service at all.
          //
          // Only the scratch is rowless — every other project still resolves.
          // Nulling the whole store instead would let a "no row, so use the
          // current project" regression pass here while, in production, it
          // bundled the global project's worktree.
          projectStoreMock.getProjectById.mockImplementation((projectId) =>
            projectId === "scratch-1"
              ? null
              : { id: projectId, path: projectPathFor(projectId), status: "active" }
          );

          const error = await invokeExpectingRefusal(channel, refusalMode, payload);

          expect(error).toBe("Worktree not found: wt-1");
          expect(seams[seam]).not.toHaveBeenCalled();
          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
          expect(seams.getAllStatesForProjectAsync).not.toHaveBeenCalled();
          // ...and it reached for no global project to stand in for the scratch.
          expect(projectStoreMock.getCurrentProjectId).not.toHaveBeenCalled();
          expect(projectStoreMock.getProjectSettings).not.toHaveBeenCalled();
        });

        it("refuses a sender whose project row is closed", async () => {
          aimGlobalSourcesAtGlobalProject();
          const seams = registerWithScope({
            windowScopedPvm: makePvm(SENDER_PROJECT),
            depsPvm: makePvm(GLOBAL_PROJECT),
          });
          // Unlike a scratch, a closed project keeps a row *and* a valid path,
          // so it would sail through a guard that only checked for existence.
          // Hydrating it would resurrect a workspace the user closed.
          projectStoreMock.getProjectById.mockImplementation((projectId) => ({
            id: projectId,
            path: projectPathFor(projectId),
            status: projectId === SENDER_PROJECT ? "closed" : "active",
          }));

          const error = await invokeExpectingRefusal(channel, refusalMode, payload);

          expect(error).toBe("Worktree not found: wt-1");
          expect(seams[seam]).not.toHaveBeenCalled();
          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
          expect(seams.getAllStatesForProjectAsync).not.toHaveBeenCalled();
        });

        it("propagates a host read failure instead of falling back to the window", async () => {
          aimGlobalSourcesAtGlobalProject();
          const seams = registerWithScope({
            windowScopedPvm: makePvm(SENDER_PROJECT),
            depsPvm: makePvm(GLOBAL_PROJECT),
          });
          // A matched, ready host can reject; the scoped read does not swallow
          // it. A "resilience" catch that retried through the window-scoped
          // read would reopen the cross-project disclosure this fix closed, so
          // pin that the failure surfaces and no second lookup is attempted.
          seams.getAllStatesForProjectAsync.mockRejectedValueOnce(
            new Error("workspace host unavailable")
          );

          await expect(
            getInvokeHandler(channel)(mockEvent, {
              worktreeId: "wt-1",
              options: {},
              ...payload,
            })
          ).rejects.toThrow("workspace host unavailable");

          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
          expect(seams[seam]).not.toHaveBeenCalled();
        });

        it("keeps the sender's project settings when the view is evicted mid-request", async () => {
          aimGlobalSourcesAtGlobalProject();
          // The view's binding survives until the handler awaits the workspace,
          // then eviction drops it — the settings must already be pinned by then.
          let boundProject: string | null = SENDER_PROJECT;
          const seams = registerWithScope({
            windowScopedPvm: { getProjectIdForWebContents: vi.fn(() => boundProject) },
            depsPvm: makePvm(GLOBAL_PROJECT),
            onWorkspaceCall: () => {
              boundProject = null;
            },
          });

          await invoke(channel, payload);

          // The eviction has to have actually happened for the rest to mean
          // anything: if the lookup stopped triggering the hook, every
          // assertion below would still pass without the race being run.
          expect(boundProject).toBeNull();
          const mergedOptions = seams[seam].mock.calls[0][optionsArgIndex];
          expect(mergedOptions.exclude).toEqual(senderSettings.excludedPaths);
          expect(mergedOptions.maxTotalSize).toBe(senderSettings.copyTreeSettings.maxContextSize);
          expect(projectStoreMock.getProjectSettings).toHaveBeenCalledWith(SENDER_PROJECT);
          // The worktree came from the pinned project too, not a re-resolution.
          expect(seams.getAllStatesForProjectAsync).toHaveBeenCalledWith(
            projectPathFor(SENDER_PROJECT),
            SENDER_PROJECT
          );
        });

        it.runIf(acceptsRuntimeOptions)(
          "carries scoped folder paths through validation to the service",
          async () => {
            aimGlobalSourcesAtGlobalProject();
            const seams = registerWithScope({
              windowScopedPvm: makePvm(SENDER_PROJECT),
              depsPvm: makePvm(GLOBAL_PROJECT),
            });

            await invoke(channel, { ...payload, options: { scopePaths: ["src/panels"] } });

            const mergedOptions = seams[seam].mock.calls[0][optionsArgIndex];
            // A field missing from the schema is dropped silently by Zod, so the
            // folder copy would degrade to a whole-worktree copy with no error.
            expect(mergedOptions.scopePaths).toEqual(["src/panels"]);
          }
        );

        it.skipIf(acceptsRuntimeOptions)(
          "never lets a caller scope the listing's dry run",
          async () => {
            aimGlobalSourcesAtGlobalProject();
            const seams = registerWithScope({
              windowScopedPvm: makePvm(SENDER_PROJECT),
              depsPvm: makePvm(GLOBAL_PROJECT),
            });

            await invoke(channel, { ...payload, options: { scopePaths: ["src/panels"] } });

            // The listing's budgets are recomputed over whatever the walk saw, so
            // a scoped listing would answer for a subtree while the bundle is
            // built from the root — the disagreement the channel exists to end.
            const mergedOptions = seams[seam].mock.calls[0][optionsArgIndex];
            expect(mergedOptions.scopePaths).toBeUndefined();
          }
        );

        it("falls back to the current project when no project-scoped view manager exists", async () => {
          projectStoreMock.getCurrentProjectId.mockReturnValue(GLOBAL_PROJECT);
          const seams = registerWithScope({ withSenderWindow: false });

          await invoke(channel, payload);

          const mergedOptions = seams[seam].mock.calls[0][optionsArgIndex];
          expect(mergedOptions.maxTotalSize).toBe(globalSettings.copyTreeSettings.maxContextSize);
          expect(mergedOptions.always).toEqual(globalSettings.copyTreeSettings.alwaysInclude);
          expect(projectStoreMock.getProjectSettings).toHaveBeenCalledWith(GLOBAL_PROJECT);
          // The lenient fallback is deliberate, and it still resolves the
          // worktree through the project it settled on — a senderless call must
          // never reach the unscoped read, which unions every live host.
          expect(seams.getAllStatesForProjectAsync).toHaveBeenCalledWith(
            projectPathFor(GLOBAL_PROJECT),
            GLOBAL_PROJECT
          );
          expect(seams.getAllStatesAsync).not.toHaveBeenCalled();
        });
      }
    );
  });
});

const mockSender = { sender: { id: 1 } } as never;

describe("file-backed generation", () => {
  let tmpRoot: string;
  /** The destination the handler reserved and handed to the workspace host. */
  let lastOutputPath: string | undefined;

  /**
   * Stand in for the workspace host: write the bundle where the handler asked,
   * exactly as the streaming service does, and report only the path back.
   */
  function makeService(body: string, overrides: Record<string, unknown> = {}) {
    const generateContext = vi.fn(
      async (_root: string, _options: unknown, _onProgress: unknown, outputPath?: string) => {
        lastOutputPath = outputPath;
        if (!outputPath) return { content: body, fileCount: 2 };
        await nodeFs.writeFile(outputPath, body, { encoding: "utf8", mode: 0o600 });
        return {
          content: "",
          fileCount: 2,
          filePath: outputPath,
          outputBytes: Buffer.byteLength(body, "utf8"),
          stats: { totalSize: 10, duration: 3 },
          ...overrides,
        };
      }
    );

    browserWindowMock.fromWebContents.mockReturnValue({ id: 7, isDestroyed: () => false });
    ipcMainMock.handle.mockClear();
    registerCopyTreeHandlers({
      mainWindow: {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: vi.fn() },
      },
      ptyClient: {
        hasTerminal: vi.fn(() => true),
        isAssistantTerminal: vi.fn(() => false),
        getTerminalInfo: vi.fn(async () => PASTE_READY_AGENT),
        write: vi.fn(),
      },
      worktreeService: {
        getAllStatesForProjectAsync: vi.fn(async () => [
          { id: "wt-1", path: "/repos/daintree", branch: "main" },
        ]),
        generateContext,
        testConfig: vi.fn(),
        getContextFileTree: vi.fn(),
      },
    } as never);
    return generateContext;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    _resetRateLimitQueuesForTest();
    _resetReservedPathsForTests();
    lastOutputPath = undefined;
    tmpRoot = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), "daintree-handlers-"));
    // contextDir() reads os.tmpdir() per call, so redirecting the temp vars
    // keeps every bundle this suite writes inside its own scratch directory.
    vi.stubEnv("TMPDIR", tmpRoot);
    vi.stubEnv("TEMP", tmpRoot);
    vi.stubEnv("TMP", tmpRoot);
    // These cases are about the bundle's destination, not project scoping, but
    // the worktree lookup still has to resolve — so give them a project to
    // resolve through, with neutral settings. Leaving getProjectSettings unset
    // would reach the same assertions through loadCopyTreeProjectSettings'
    // catch block, testing error recovery rather than the ordinary path.
    projectStoreMock.getCurrentProjectId.mockReturnValue("proj-file-backed");
    projectStoreMock.getProjectById.mockReturnValue({
      id: "proj-file-backed",
      path: "/repos/daintree",
      status: "active",
    });
    projectStoreMock.getProjectSettings.mockReset();
    projectStoreMock.getProjectSettings.mockResolvedValue({
      excludedPaths: [],
      copyTreeSettings: {},
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await nodeFs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("returns a path instead of the bundle, and never asks the host for the string", async () => {
    const body = "<files>a very large bundle</files>";
    const generateContext = makeService(body);
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, { worktreeId: "wt-1" })) as Record<string, unknown>;

    expect(result.filePath).toBe(lastOutputPath);
    expect(result.content).toBe("");
    expect(result.outputBytes).toBe(Buffer.byteLength(body, "utf8"));
    // The destination reached the host, which is what keeps the bundle off the
    // worker → host → main crossings.
    expect(generateContext.mock.calls[0][3]).toBe(lastOutputPath);
    expect(await nodeFs.readFile(result.filePath as string, "utf8")).toBe(body);
  });

  it("writes the bundle into the shared context directory", async () => {
    makeService("<files/>");
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, { worktreeId: "wt-1" })) as Record<string, unknown>;

    expect(nodePath.dirname(result.filePath as string)).toBe(contextDir());
    expect(nodePath.basename(result.filePath as string)).toMatch(/^daintree-main-.*\.xml$/);
  });

  it("takes the extension from the merged format", async () => {
    makeService("# context");
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, {
      worktreeId: "wt-1",
      options: { format: "markdown" },
    })) as Record<string, unknown>;

    expect(result.filePath).toMatch(/\.md$/);
  });

  it("reads a small bundle back whole when content was asked for", async () => {
    makeService("<files>body</files>");
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, {
      worktreeId: "wt-1",
      includeContent: true,
    })) as Record<string, unknown>;

    expect(result.content).toBe("<files>body</files>");
    expect(result.contentTruncated).toBe(false);
    expect(result.filePath).toBe(lastOutputPath);
  });

  it("keeps an opted-in result inside the tool-result budget for a huge bundle", async () => {
    makeService("<file>".concat("x".repeat(400_000), "</file>"));
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, {
      worktreeId: "wt-1",
      includeContent: true,
    })) as Record<string, unknown>;

    expect(result.contentTruncated).toBe(true);
    // The transport drops structuredContent and flags isError past 50 KiB, so
    // the opt-in is only useful if the whole serialized result stays under it.
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThan(50 * 1024);
    // The file still holds everything the head was cut from.
    expect((await nodeFs.stat(result.filePath as string)).size).toBeGreaterThan(400_000);
  });

  it("ignores an output path supplied by the caller", async () => {
    const generateContext = makeService("<files/>");
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);
    const hijack = nodePath.join(tmpRoot, "attacker-owned.xml");

    const result = (await handler(mockSender, {
      worktreeId: "wt-1",
      outputPath: hijack,
      options: { outputPath: hijack, output: hijack },
    })) as Record<string, unknown>;

    // The destination is main's alone. Honouring a caller's would turn a
    // context dump into an arbitrary file write for any MCP consumer.
    expect(generateContext.mock.calls[0][3]).not.toBe(hijack);
    expect(result.filePath).not.toBe(hijack);
    await expect(nodeFs.access(hijack)).rejects.toThrow();
  });

  it("refuses a result that names a file other than the one reserved", async () => {
    makeService("<files/>", { filePath: "/tmp/somewhere-else.xml" });
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, { worktreeId: "wt-1" })) as Record<string, unknown>;

    expect(result.error).toBe("Failed to generate context");
    expect(result.filePath).toBeUndefined();
  });

  it("puts the host-written file on the clipboard without rewriting it in main", async () => {
    const generateContext = makeService("<files>clipboard me</files>");
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE);

    const result = (await handler(mockSender, { worktreeId: "wt-1" })) as Record<string, unknown>;

    expect(result.filePath).toBe(lastOutputPath);
    expect(result.content).toBe("");
    expect(generateContext.mock.calls[0][3]).toBe(lastOutputPath);

    const onClipboard = clipboardMock.writeText.mock.calls
      .concat(clipboardMock.writeBuffer.mock.calls)
      .flat()
      .map((value) => (Buffer.isBuffer(value) ? value.toString("utf8") : String(value)))
      .join("\n");
    expect(onClipboard).toContain(result.filePath as string);
    expect(await nodeFs.readFile(result.filePath as string, "utf8")).toBe(
      "<files>clipboard me</files>"
    );
  });
  describe("bundle grants for a remote Shell", () => {
    function remoteEndpoint(): ClientEndpoint {
      return {
        endpointId: "remote:-1",
        clientId: "client--1",
        projectId: "proj-file-backed",
        kind: "remote-view",
        handle: -1,
        send: vi.fn(),
        request: vi.fn(),
        onClose: () => ({ dispose: () => undefined }),
        isClosed: () => false,
      } as unknown as ClientEndpoint;
    }

    async function generateFrom(endpoint: ClientEndpoint, payload: Record<string, unknown>) {
      return getIpcDispatcher().invokeForEndpoint(
        {
          endpoint,
          client: {
            clientId: endpoint.clientId,
            clientName: "b",
            platform: "darwin",
            kind: "remote",
          },
        },
        CHANNELS.COPYTREE_GENERATE,
        [payload]
      );
    }

    beforeEach(() => {
      _resetRemoteServicesForTest();
      getIpcDispatcher().setInvokeEnveloper(async (_channel, _args, call) =>
        wrapSuccess(await call())
      );
    });

    afterEach(() => {
      getIpcDispatcher().setInvokeEnveloper(null);
      _resetRemoteServicesForTest();
    });

    it("grants the generated bundle to the remote endpoint that asked for it", async () => {
      makeService("<files/>");
      const recordBundle = vi.fn();
      registerRemoteService("hostFileService", { recordBundle } as never);
      const endpoint = remoteEndpoint();

      const envelope = (await generateFrom(endpoint, { worktreeId: "wt-1" })) as {
        ok: boolean;
        data: { filePath: string };
      };

      expect(envelope.ok).toBe(true);
      expect(envelope.data.filePath).toBe(lastOutputPath);
      expect(recordBundle).toHaveBeenCalledTimes(1);
      expect(recordBundle).toHaveBeenCalledWith(endpoint, lastOutputPath);
    });

    it("grants nothing for a failed run", async () => {
      makeService("<files/>", { error: "boom" });
      const recordBundle = vi.fn();
      registerRemoteService("hostFileService", { recordBundle } as never);

      await generateFrom(remoteEndpoint(), { worktreeId: "wt-1" });

      expect(recordBundle).not.toHaveBeenCalled();
    });

    it("grants nothing to a local view", async () => {
      makeService("<files/>");
      const recordBundle = vi.fn();
      registerRemoteService("hostFileService", { recordBundle } as never);

      const result = (await getInvokeHandler(CHANNELS.COPYTREE_GENERATE)(mockSender, {
        worktreeId: "wt-1",
      })) as Record<string, unknown>;

      expect(result.filePath).toBe(lastOutputPath);
      expect(recordBundle).not.toHaveBeenCalled();
    });

    it("still answers a remote caller when the host's file service isn't running", async () => {
      makeService("<files/>");
      const envelope = (await generateFrom(remoteEndpoint(), { worktreeId: "wt-1" })) as {
        ok: boolean;
        data: { filePath: string };
      };
      expect(envelope.data.filePath).toBe(lastOutputPath);
    });
  });

  it("runs a named generate once and answers a retry from the operation record", async () => {
    const events: OperationsEvent[] = [];
    const registry = new OperationRegistry({ emit: (_projectId, event) => events.push(event) });
    _resetOperationRegistryForTest(registry);
    const generateContext = makeService("<files/>");
    // No sender window: progress takes the broadcast path this suite can observe.
    browserWindowMock.fromWebContents.mockReturnValue(null);
    const writeBundle = generateContext.getMockImplementation()!;
    generateContext.mockImplementationOnce(async (root, options, onProgress, outputPath) => {
      (onProgress as (p: { stage: string; progress: number; message: string }) => void)({
        stage: "load",
        progress: 0.5,
        message: "Loading",
      });
      return writeBundle(root, options, onProgress, outputPath);
    });
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const first = (await handler(mockSender, { worktreeId: "wt-1", opId: "ct-1" })) as Record<
      string,
      unknown
    >;
    const retry = (await handler(mockSender, { worktreeId: "wt-1", opId: "ct-1" })) as Record<
      string,
      unknown
    >;

    expect(generateContext).toHaveBeenCalledTimes(1);
    expect(retry.filePath).toBe(first.filePath);
    expect(events).toContainEqual({
      type: "progress",
      progress: expect.objectContaining({ opId: "ct-1", kind: "copytree", stage: "load" }),
    });
    // The record keeps a summary, never the bundle.
    expect(registry.status("ct-1")).toMatchObject({
      status: "succeeded",
      result: { fileCount: 2, filePath: first.filePath },
    });
  });

  it("generates every time for callers that name no operation, recording nothing", async () => {
    const events: OperationsEvent[] = [];
    const registry = new OperationRegistry({ emit: (_projectId, event) => events.push(event) });
    _resetOperationRegistryForTest(registry);
    const generateContext = makeService("<files/>");
    const send = vi.fn();
    browserWindowMock.fromWebContents.mockReturnValue({
      id: 7,
      isDestroyed: () => false,
      webContents: { send, isDestroyed: () => false },
    });
    const writeBundle = generateContext.getMockImplementation()!;
    generateContext.mockImplementation(async (root, options, onProgress, outputPath) => {
      (onProgress as (p: { stage: string; progress: number; message: string }) => void)({
        stage: "load",
        progress: 0.5,
        message: "Loading",
      });
      return writeBundle(root, options, onProgress, outputPath);
    });
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-1" });
    await handler(mockSender, { worktreeId: "wt-1" });

    expect(generateContext).toHaveBeenCalledTimes(2);
    expect(registry.list()).toEqual([]);
    expect(events).toEqual([]);
    // Progress still reaches the renderer, without an operation stamp.
    const progress = send.mock.calls
      .filter(([channel]) => channel === CHANNELS.COPYTREE_PROGRESS)
      .map(([, event]) => event as Record<string, unknown>);
    expect(progress.length).toBeGreaterThan(0);
    for (const event of progress) expect(event).not.toHaveProperty("opId");
  });

  it.each([
    [CHANNELS.COPYTREE_GENERATE, { worktreeId: "wt-1" }],
    [CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE, { worktreeId: "wt-1" }],
    [CHANNELS.COPYTREE_INJECT, { worktreeId: "wt-1", terminalId: "term-1" }],
  ])("%s rejects a malformed opId before any work", async (channel, payload) => {
    const registry = new OperationRegistry();
    _resetOperationRegistryForTest(registry);
    const generateContext = makeService("<files/>");
    const handler = getInvokeHandler(channel);

    for (const opId of ["has space", "", "x".repeat(129), 7, null]) {
      await expect(handler(mockSender, { ...payload, opId })).rejects.toMatchObject({
        code: "VALIDATION",
      });
    }
    expect(generateContext).not.toHaveBeenCalled();
    expect(registry.list()).toEqual([]);
  });
});

describe("mergeCopyTreeOptions", () => {
  it("combines project excluded paths when runtime exclude is not provided", () => {
    const result = mergeCopyTreeOptions(
      {
        excludedPaths: ["node_modules", ".cache"],
        copyTreeSettings: {
          alwaysExclude: ["dist"],
        } as never,
      },
      { maxFileSize: 1024 }
    );

    expect(result.exclude).toEqual(["node_modules", ".cache", "dist"]);
    expect(result.maxFileSize).toBe(1024);
  });

  it("does not override runtime exclude with project defaults", () => {
    const result = mergeCopyTreeOptions(
      {
        excludedPaths: ["node_modules"],
        copyTreeSettings: {
          alwaysExclude: ["dist"],
        } as never,
      },
      { exclude: ["runtime-only"] }
    );

    expect(result.exclude).toEqual(["runtime-only"]);
  });

  it("applies project defaults only when runtime values are unset", () => {
    const result = mergeCopyTreeOptions(
      {
        excludedPaths: ["node_modules"],
        copyTreeSettings: {
          maxContextSize: 1000,
          maxFileSize: 2000,
          charLimit: 3000,
          strategy: "modified",
          alwaysInclude: ["README.md"],
        } as never,
      },
      {
        maxTotalSize: 9999,
        sort: "name",
      }
    );

    expect(result.maxTotalSize).toBe(9999);
    expect(result.maxFileSize).toBe(2000);
    expect(result.charLimit).toBe(3000);
    expect(result.sort).toBe("name");
    expect(result.always).toEqual(["README.md"]);
  });

  it("does not back-fill project settings over explicitly cleared (null) fields", () => {
    const projectSettings = {
      excludedPaths: ["node_modules"],
      copyTreeSettings: {
        maxContextSize: 1000,
        maxFileSize: 2000,
        charLimit: 3000,
        strategy: "modified",
        alwaysInclude: ["README.md"],
        alwaysExclude: ["dist"],
      } as never,
    };

    const backfilled = mergeCopyTreeOptions(projectSettings, {});
    const cleared = mergeCopyTreeOptions(projectSettings, {
      exclude: null,
      always: null,
      maxFileSize: null,
      maxTotalSize: null,
      charLimit: null,
      sort: null,
    });

    // The same settings that back-fill absent fields must not survive cleared ones.
    expect(backfilled.maxTotalSize).toBeDefined();
    expect(backfilled.maxFileSize).toBeDefined();
    expect(backfilled.charLimit).toBeDefined();
    expect(backfilled.sort).toBeDefined();
    expect(backfilled.always).toBeDefined();
    expect(backfilled.exclude).toBeDefined();

    expect(cleared).toEqual({});
  });

  it("treats cleared, absent, and set fields independently in one merge", () => {
    const copyTreeSettings = {
      maxContextSize: 1000,
      maxFileSize: 2000,
      charLimit: 3000,
    };
    const result = mergeCopyTreeOptions(
      { excludedPaths: [], copyTreeSettings: copyTreeSettings as never },
      { maxTotalSize: null, charLimit: 50 }
    );

    expect(result.maxTotalSize).toBeUndefined(); // cleared → no back-fill
    expect(result.maxFileSize).toBe(copyTreeSettings.maxFileSize); // absent → back-filled
    expect(result.charLimit).toBe(50); // runtime wins
  });

  it("strips null sentinels so the result only carries values or absent keys", () => {
    const result = mergeCopyTreeOptions(undefined, {
      format: "xml",
      maxTotalSize: null,
      exclude: null,
    });

    expect(result.format).toBe("xml");
    expect("maxTotalSize" in result).toBe(false);
    expect("exclude" in result).toBe(false);
  });
});

describe("buildRemoteComputeBlock", () => {
  it("returns empty string when worktree has no resourceStatus", () => {
    const worktree = { resourceStatus: undefined };
    const block = buildRemoteComputeBlock(worktree);
    expect(block).toBe("");
  });

  it("includes full Remote Compute block with endpoint and connect command when status is ready", () => {
    const worktree = {
      resourceStatus: {
        provider: "aws",
        lastStatus: "ready",
        endpoint: "ec2-1-2-3-4.compute.amazonaws.com",
      },
      resourceConnectCommand: "ssh -i key.pem root@ec2-1-2-3-4.compute.amazonaws.com",
    };
    const block = buildRemoteComputeBlock(worktree);
    expect(block).toContain("## Remote Compute");
    expect(block).toContain("Provider: aws");
    expect(block).toContain("Status: ready");
    expect(block).toContain("Endpoint: ec2-1-2-3-4.compute.amazonaws.com");
    expect(block).toContain(
      "Run remote commands: ssh -i key.pem root@ec2-1-2-3-4.compute.amazonaws.com"
    );
    expect(block).toContain('daintree-remote "<command>"');
  });

  it("includes informational Remote Compute block without connect command when status is provisioning", () => {
    const worktree = {
      resourceStatus: {
        provider: "gcp",
        lastStatus: "provisioning",
      },
      resourceConnectCommand: undefined,
    };
    const block = buildRemoteComputeBlock(worktree);
    expect(block).toContain("## Remote Compute");
    expect(block).toContain("Provider: gcp");
    expect(block).toContain("Status: provisioning");
    expect(block).toContain("Resource is not yet available for remote execution");
    expect(block).not.toContain("Run remote commands:");
    expect(block).not.toContain("daintree-remote");
  });

  it("uses unknown provider when provider is undefined", () => {
    const worktree = {
      resourceStatus: {
        lastStatus: "provisioning",
      },
      resourceConnectCommand: undefined,
    };
    const block = buildRemoteComputeBlock(worktree);
    expect(block).toContain("Provider: unknown");
  });
});

describe("escapeXml", () => {
  it("escapes ampersands first to avoid double-encoding", () => {
    expect(escapeXml("a & b")).toBe("a &amp; b");
    expect(escapeXml("&lt;")).toBe("&amp;lt;");
  });

  it("escapes the five XML special characters", () => {
    expect(escapeXml(`<a href="x">'y'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&apos;y&apos;&lt;/a&gt;"
    );
  });

  it("makes adversarial TMPDIR-style paths safe to embed in a plist string", () => {
    const malicious = `/tmp/evil&</string><array><string>/etc/passwd</string></array>`;
    const escaped = escapeXml(malicious);
    expect(escaped).not.toContain("</string>");
    expect(escaped).not.toContain("<array>");
    expect(escaped).toContain("&amp;");
    expect(escaped).toContain("&lt;/string&gt;");
  });
});

describe("nextChunkBoundary", () => {
  const CHUNK = 4096;

  it("returns start + chunkSize when content is well past the chunk boundary", () => {
    const content = "a".repeat(CHUNK * 3);
    expect(nextChunkBoundary(content, 0, CHUNK)).toBe(CHUNK);
    expect(nextChunkBoundary(content, CHUNK, CHUNK)).toBe(CHUNK * 2);
  });

  it("returns content.length when the remaining content is shorter than chunkSize", () => {
    const content = "a".repeat(100);
    expect(nextChunkBoundary(content, 0, CHUNK)).toBe(100);
  });

  it("backs off by one code unit when a high surrogate sits at the boundary", () => {
    // Build a string where position CHUNK-1 is the high surrogate of "𝄞" (U+1D11E).
    // Pad with `CHUNK - 1` ASCII chars, then place the supplementary char at the boundary.
    const padding = "a".repeat(CHUNK - 1);
    const surrogatePair = "𝄞"; // U+1D11E MUSICAL SYMBOL G CLEF
    const content = padding + surrogatePair + "tail";
    // Without the backoff: end = CHUNK, slice(0, CHUNK) ends with a lone high surrogate.
    // With the backoff: end = CHUNK - 1, slice(0, CHUNK - 1) ends with the last `a`.
    const end = nextChunkBoundary(content, 0, CHUNK);
    expect(end).toBe(CHUNK - 1);
    const chunk = content.slice(0, end);
    expect(chunk.charCodeAt(chunk.length - 1)).toBe("a".charCodeAt(0));

    // Next iteration starts at the high surrogate and pulls the full pair plus tail.
    const nextEnd = nextChunkBoundary(content, end, CHUNK);
    expect(nextEnd).toBe(content.length);
    const nextChunk = content.slice(end, nextEnd);
    expect(nextChunk).toBe(surrogatePair + "tail");
  });

  it("does not back off when the boundary lands on a low surrogate (pair already complete in previous chunk)", () => {
    // Previous chunk ended with the high surrogate; this one starts with the low surrogate.
    // We only back off when the LAST unit is a high surrogate, never on low surrogates.
    const surrogatePair = "𝄞";
    const content = surrogatePair + "x".repeat(CHUNK);
    // Slice that ends right after the low surrogate (position 2): no backoff.
    expect(nextChunkBoundary(content, 0, 2)).toBe(2);
  });

  it("does not back off at the very end of content", () => {
    const surrogatePair = "𝄞";
    const content = "a" + surrogatePair;
    // End == content.length, no need to back off because the pair is fully inside.
    expect(nextChunkBoundary(content, 0, CHUNK)).toBe(content.length);
  });

  it("never backs off below start, so the loop always advances even with chunkSize 1", () => {
    // Pathological: chunkSize 1 starting on a high surrogate. Backing off
    // would return start, infinite-looping the caller. The guard must keep
    // end > start by including the lone code unit instead.
    const surrogatePair = "𝄞";
    const content = surrogatePair + "tail";
    const end = nextChunkBoundary(content, 0, 1);
    expect(end).toBeGreaterThan(0);

    // Walk the entire string with chunkSize 1 and assert we terminate.
    let i = 0;
    let iterations = 0;
    while (i < content.length) {
      const next = nextChunkBoundary(content, i, 1);
      expect(next).toBeGreaterThan(i);
      i = next;
      iterations++;
      if (iterations > content.length * 2) {
        throw new Error("nextChunkBoundary failed to advance with chunkSize 1");
      }
    }
    expect(i).toBe(content.length);
  });

  it("makes consecutive calls walk a string of all-surrogate-pair characters without splitting any pair", () => {
    // 1000 supplementary-plane characters → 2000 UTF-16 code units.
    const supplementary = "𝄞";
    const content = supplementary.repeat(1000);

    let i = 0;
    let totalChunks = 0;
    while (i < content.length) {
      const end = nextChunkBoundary(content, i, 17); // odd chunk size to force boundary backoffs
      const chunk = content.slice(i, end);
      // Every chunk must contain whole code points only.
      // High surrogates (0xD800-0xDBFF) must be followed by a low surrogate within the chunk.
      for (let j = 0; j < chunk.length; j++) {
        const u = chunk.charCodeAt(j);
        if (u >= 0xd800 && u <= 0xdbff) {
          expect(j + 1).toBeLessThan(chunk.length);
          const next = chunk.charCodeAt(j + 1);
          expect(next).toBeGreaterThanOrEqual(0xdc00);
          expect(next).toBeLessThanOrEqual(0xdfff);
          j++;
        }
      }
      i = end;
      totalChunks++;
      if (totalChunks > content.length) {
        throw new Error("Loop did not advance — possible infinite loop in nextChunkBoundary");
      }
    }
    expect(i).toBe(content.length);
  });
});

describe("copy-tree run history recording", () => {
  const PROJECT_ID = "a1b2c3d4".repeat(8);
  let tmpRoot: string;

  /**
   * Register the handlers against a workspace host that reports a completed
   * run. `overrides` shapes what the host returns so a test can drive the
   * failure paths.
   */
  let ptyClient: {
    hasTerminal: ReturnType<typeof vi.fn>;
    isAssistantTerminal: ReturnType<typeof vi.fn>;
    getTerminalInfo: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  function makeService(
    overrides: Record<string, unknown> = {},
    hasTerminal = true,
    isAssistantTerminal = false
  ) {
    const generateContext = vi.fn(
      async (_root: string, _options: unknown, _onProgress: unknown, outputPath?: string) => {
        const body = "<files/>";
        if (outputPath) {
          await nodeFs.writeFile(outputPath, body, { encoding: "utf8", mode: 0o600 });
        }
        return {
          content: body,
          fileCount: 12,
          ...(outputPath
            ? { filePath: outputPath, outputBytes: Buffer.byteLength(body, "utf8") }
            : {}),
          stats: { totalSize: 345, duration: 67 },
          ...overrides,
        };
      }
    );

    browserWindowMock.fromWebContents.mockReturnValue({ id: 7, isDestroyed: () => false });
    ipcMainMock.handle.mockClear();
    ptyClient = {
      hasTerminal: vi.fn(() => hasTerminal),
      isAssistantTerminal: vi.fn(() => isAssistantTerminal),
      getTerminalInfo: vi.fn(async () => (hasTerminal ? PASTE_READY_AGENT : null)),
      write: vi.fn(),
    };
    registerCopyTreeHandlers({
      mainWindow: {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: vi.fn() },
      },
      ptyClient,
      worktreeService: {
        getAllStatesForProjectAsync: vi.fn(async () => [
          { id: "wt-1", path: "/repos/daintree", branch: "main" },
        ]),
        generateContext,
        testConfig: vi.fn(),
        getContextFileTree: vi.fn(),
      },
    } as never);
    return generateContext;
  }

  function lastRecordedRun(): [string | null, CopyTreeHistoryAppendInput] {
    const calls = copyTreeHistoryMock.recordCopyTreeRun.mock.calls;
    const last = calls[calls.length - 1];
    if (!last) throw new Error("recordCopyTreeRun was never called");
    return last;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    _resetRateLimitQueuesForTest();
    _resetReservedPathsForTests();
    copyTreeHistoryMock.recordCopyTreeRun.mockReset().mockResolvedValue(undefined);
    tmpRoot = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), "daintree-history-"));
    vi.stubEnv("TMPDIR", tmpRoot);
    vi.stubEnv("TEMP", tmpRoot);
    vi.stubEnv("TMP", tmpRoot);
    projectStoreMock.getCurrentProjectId.mockReturnValue(PROJECT_ID);
    // The recorded project id comes from the same resolution the worktree
    // lookup uses, so the row has to resolve for the run to reach the history.
    projectStoreMock.getProjectById.mockReturnValue({
      id: PROJECT_ID,
      path: "/repos/daintree",
      status: "active",
    });
    projectStoreMock.getProjectSettings.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await nodeFs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("records a generate run once, against the resolved project", async () => {
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-1", source: "toolbar" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).toHaveBeenCalledTimes(1);
    const [projectId, input] = lastRecordedRun();
    expect(projectId).toBe(PROJECT_ID);
    expect(input).toMatchObject({
      source: "toolbar",
      worktreeId: "wt-1",
      stats: { fileCount: 12, totalSize: 345, duration: 67 },
    });
  });

  it("records a clipboard run once", async () => {
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE);

    await handler(mockSender, { worktreeId: "wt-1", source: "worktree-card" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).toHaveBeenCalledTimes(1);
    expect(lastRecordedRun()[1]).toMatchObject({ source: "worktree-card" });
  });

  it("records an injection run — same intent, different delivery", async () => {
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_INJECT);

    await handler(mockSender, { terminalId: "t-1", worktreeId: "wt-1", source: "mcp" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).toHaveBeenCalledTimes(1);
    expect(lastRecordedRun()[1]).toMatchObject({ source: "mcp", worktreeId: "wt-1" });
  });

  /**
   * The caller-supplied label reaching history (#11734).
   *
   * Every channel is covered rather than one representative: each validates
   * through its own payload schema, and an ordinary zod object *strips* an
   * undeclared key instead of rejecting it. A channel that was missed would
   * therefore keep passing every other assertion in this file while silently
   * dropping the name — the exact failure this table exists to catch.
   */
  describe.each([
    { channel: CHANNELS.COPYTREE_GENERATE, extra: {} as Record<string, unknown> },
    { channel: CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE, extra: {} as Record<string, unknown> },
    { channel: CHANNELS.COPYTREE_INJECT, extra: { terminalId: "t-1" } },
  ])("$channel run name", ({ channel, extra }) => {
    it("forwards the raw value, leaving normalization to the history layer", async () => {
      makeService();
      const handler = getInvokeHandler(channel);

      // Untrimmed on purpose: `applyCopyTreeRun` owns blank-as-absent and
      // truncation, so trimming here too would give the same input two
      // normalizations that can drift apart.
      await handler(mockSender, { worktreeId: "wt-1", name: "  spaced  ", ...extra });

      expect(lastRecordedRun()[1].name).toBe("  spaced  ");
    });

    it("records the run with no name when none was supplied", async () => {
      makeService();
      const handler = getInvokeHandler(channel);

      await handler(mockSender, { worktreeId: "wt-1", ...extra });

      expect(copyTreeHistoryMock.recordCopyTreeRun).toHaveBeenCalledTimes(1);
      expect(lastRecordedRun()[1].name).toBeUndefined();
    });
  });

  it("stores the caller's runtime options, not the settings-merged ones", async () => {
    projectStoreMock.getProjectSettings.mockResolvedValue({
      excludedPaths: ["vendor"],
      copyTreeSettings: { maxContextSize: 4242, alwaysInclude: ["*.md"] },
    });
    projectStoreMock.getProjectById.mockReturnValue({
      id: PROJECT_ID,
      path: "/repos/daintree",
      status: "active",
    });
    windowRefMock.getProjectViewManager.mockReturnValue({
      getProjectIdForWebContents: () => PROJECT_ID,
    });
    const generateContext = makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, {
      worktreeId: "wt-1",
      options: { modified: true },
      source: "toolbar",
    });

    // The host really did receive the merged options...
    const mergedOptions = generateContext.mock.calls[0][1] as Record<string, unknown>;
    expect(mergedOptions.maxTotalSize).toBe(4242);
    // ...while the record keeps only what the caller asked for, so a re-run
    // picks up whatever the project settings say at that later time.
    expect(lastRecordedRun()[1].options).toEqual({ modified: true });
  });

  it("records an absent source as unknown rather than guessing a surface", async () => {
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-1" });

    expect(lastRecordedRun()[1]).toMatchObject({ source: "unknown", options: {} });
  });

  it("records the file count even when the host reported no stats", async () => {
    makeService({ stats: undefined });
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-1" });

    expect(lastRecordedRun()[1].stats).toEqual({
      fileCount: 12,
      totalSize: undefined,
      duration: undefined,
    });
  });

  it("does not record a failed generation", async () => {
    makeService({ error: "Failed to generate context" });
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-1" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("does not record a run whose worktree could not be found", async () => {
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-missing" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("does not record an injection into a terminal that no longer exists", async () => {
    makeService({}, false);
    const handler = getInvokeHandler(CHANNELS.COPYTREE_INJECT);

    await handler(mockSender, { terminalId: "t-gone", worktreeId: "wt-1" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("refuses an injection into the Daintree Assistant before generating anything", async () => {
    const generateContext = makeService({}, true, true);
    const handler = getInvokeHandler(CHANNELS.COPYTREE_INJECT);

    const result = await handler(mockSender, {
      terminalId: "t-assistant",
      worktreeId: "wt-1",
      source: "mcp",
    });

    expect(result).toMatchObject({ fileCount: 0, error: expect.stringContaining("Assistant") });
    expect(ptyClient.isAssistantTerminal).toHaveBeenCalledWith("t-assistant");
    expect(generateContext).not.toHaveBeenCalled();
    expect(ptyClient.write).not.toHaveBeenCalled();
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("releases the terminal after a refusal, so a later injection into it goes through", async () => {
    makeService({}, true, true);
    const handler = getInvokeHandler(CHANNELS.COPYTREE_INJECT);
    await handler(mockSender, { terminalId: "t-1", worktreeId: "wt-1" });

    ptyClient.isAssistantTerminal.mockReturnValue(false);
    const result = await handler(mockSender, { terminalId: "t-1", worktreeId: "wt-1" });

    expect(result).toMatchObject({ fileCount: 12 });
    expect(result).not.toHaveProperty("error");
    const written = ptyClient.write.mock.calls.map(([, data]) => data).join("");
    expect(written).toBe("\x1b[200~<files/>\x1b[201~");
  });

  it("does not record a rejected payload", async () => {
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    await handler(mockSender, { worktreeId: "wt-1", source: "not-a-surface" });

    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("still returns the copy result when recording rejects", async () => {
    // recordCopyTreeRun swallows its own failures, but the handler must not
    // depend on that: a rejection here must not turn a delivered copy into an
    // error the user sees.
    copyTreeHistoryMock.recordCopyTreeRun.mockRejectedValue(new Error("disk on fire"));
    makeService();
    const handler = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);

    const result = (await handler(mockSender, { worktreeId: "wt-1" })) as Record<string, unknown>;

    expect(result.error).toBeUndefined();
    expect(result.fileCount).toBe(12);
  });
});

describe("copyTree generate-and-copy-file — workspace root (#13210)", () => {
  const sender = { sender: { id: 1 } } as never;
  // Resolved so they are fully qualified on Windows too (a drive root there).
  const PROJECT = { id: "proj-plain", path: nodePath.resolve("/folders/plain"), status: "active" };
  const SCRATCH = { id: "scratch-1", path: nodePath.resolve("/scratches/scratch-1") };

  function handler(): (...args: unknown[]) => Promise<Record<string, unknown>> {
    const call = (ipcMainMock.handle as Mock).mock.calls.find(
      ([channel]) => channel === CHANNELS.COPYTREE_GENERATE_AND_COPY_FILE
    );
    if (!call) throw new Error("generate-and-copy-file handler not registered");
    return call[1] as (...args: unknown[]) => Promise<Record<string, unknown>>;
  }

  /** The workspace the sending view is bound to, read through deps' ProjectViewManager. */
  let boundWorkspaceId: string | null = null;
  function bindView(workspaceId: string | null): void {
    boundWorkspaceId = workspaceId;
  }

  let tmpRoot: string;
  let worktreeService: {
    getAllStatesForProjectAsync: Mock;
    generateContext: Mock;
    cancelAllContext: Mock;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    // Earlier suites in this file leave these doubles pointed elsewhere.
    browserWindowMock.fromWebContents.mockReturnValue(null);
    windowRefMock.getProjectViewManager.mockReturnValue(null);
    copyTreeHistoryMock.recordCopyTreeRun.mockReset();
    boundWorkspaceId = null;
    _resetRateLimitQueuesForTest();
    _resetReservedPathsForTests();
    tmpRoot = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), "daintree-root-copy-"));
    vi.stubEnv("TMPDIR", tmpRoot);
    vi.stubEnv("TEMP", tmpRoot);
    vi.stubEnv("TMP", tmpRoot);

    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    projectStoreMock.getProjectById.mockImplementation((id) =>
      id === PROJECT.id ? PROJECT : null
    );
    projectStoreMock.getProjectSettings.mockResolvedValue({
      excludedPaths: [],
      copyTreeSettings: {},
    });
    scratchStoreMock.getScratchById.mockImplementation((id) =>
      id === SCRATCH.id ? SCRATCH : undefined
    );
    rootCopyMock.generateWorkspaceRootContext.mockImplementation(
      async (_root: string, _options: unknown, _onProgress: unknown, outputPath: string) => {
        await nodeFs.writeFile(outputPath, "<files/>", "utf8");
        return { content: "", fileCount: 4, filePath: outputPath, outputBytes: 8 };
      }
    );

    worktreeService = {
      // A non-git project's host answers with no worktrees at all.
      getAllStatesForProjectAsync: vi.fn(async () => []),
      generateContext: vi.fn(),
      cancelAllContext: vi.fn(),
    };
    registerCopyTreeHandlers({
      mainWindow: { isDestroyed: () => false, webContents: { isDestroyed: () => false } },
      worktreeService,
      projectViewManager: { getProjectIdForWebContents: () => boundWorkspaceId },
    } as never);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await nodeFs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("copies a non-git project's root on main's own worker, never through a workspace host", async () => {
    bindView(PROJECT.id);

    const result = await handler()(sender, { source: "toolbar" });

    expect(result.error).toBeUndefined();
    expect(result.fileCount).toBe(4);
    expect(rootCopyMock.generateWorkspaceRootContext).toHaveBeenCalledTimes(1);
    expect(rootCopyMock.generateWorkspaceRootContext.mock.calls[0]?.[0]).toBe(PROJECT.path);
    expect(worktreeService.generateContext).not.toHaveBeenCalled();
    expect(worktreeService.getAllStatesForProjectAsync).not.toHaveBeenCalled();
    // History keeps its non-empty provenance field by recording the root.
    expect(copyTreeHistoryMock.recordCopyTreeRun).toHaveBeenCalledWith(
      PROJECT.id,
      expect.objectContaining({ worktreeId: PROJECT.path, source: "toolbar" })
    );
  });

  it("copies a scratch's own folder, which has no workspace host at all", async () => {
    bindView(SCRATCH.id);

    const result = await handler()(sender, {});

    expect(result.error).toBeUndefined();
    expect(rootCopyMock.generateWorkspaceRootContext.mock.calls[0]?.[0]).toBe(SCRATCH.path);
    // A scratch has no project row, so there is no project history to append to.
    expect(copyTreeHistoryMock.recordCopyTreeRun).toHaveBeenCalledWith(null, expect.anything());
  });

  it("never widens a named worktree that doesn't resolve to the workspace root", async () => {
    bindView(PROJECT.id);

    const gone = nodePath.join(PROJECT.path, "gone");
    const result = await handler()(sender, { worktreeId: gone });

    expect(result.error).toBe(`Worktree not found: ${gone}`);
    expect(rootCopyMock.generateWorkspaceRootContext).not.toHaveBeenCalled();
    expect(clipboardMock.writeBuffer).not.toHaveBeenCalled();
    expect(clipboardMock.writeText).not.toHaveBeenCalled();
  });

  it("refuses when the sending view is bound to no workspace", async () => {
    bindView(null);
    // The global pointer must not stand in for the view's own workspace.
    projectStoreMock.getCurrentProjectId.mockReturnValue(PROJECT.id);

    const result = await handler()(sender, {});

    expect(result.error).toBe("No workspace open to copy");
    expect(rootCopyMock.generateWorkspaceRootContext).not.toHaveBeenCalled();
  });

  it("refuses a closed project's root", async () => {
    bindView(PROJECT.id);
    projectStoreMock.getProjectById.mockReturnValue({ ...PROJECT, status: "closed" });

    const result = await handler()(sender, {});

    expect(result.error).toBe("No workspace open to copy");
    expect(rootCopyMock.generateWorkspaceRootContext).not.toHaveBeenCalled();
  });

  it("refuses a root that isn't an absolute path", async () => {
    bindView(PROJECT.id);
    projectStoreMock.getProjectById.mockReturnValue({ ...PROJECT, path: "relative/dir" });

    const result = await handler()(sender, {});

    expect(result.error).toBe("No workspace open to copy");
    expect(rootCopyMock.generateWorkspaceRootContext).not.toHaveBeenCalled();
  });

  it("pins the root captured before the first await, whatever the view rebinds to", async () => {
    bindView(PROJECT.id);
    let release!: () => void;
    projectStoreMock.getProjectSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ excludedPaths: [], copyTreeSettings: {} });
        })
    );

    const pending = handler()(sender, {});
    bindView(SCRATCH.id);
    release();
    await pending;

    expect(rootCopyMock.generateWorkspaceRootContext.mock.calls[0]?.[0]).toBe(PROJECT.path);
  });

  function cancelAll(): Promise<void> {
    const call = (ipcMainMock.handle as Mock).mock.calls.find(
      ([channel]) => channel === CHANNELS.COPYTREE_CANCEL
    );
    return (call![1] as (...args: unknown[]) => Promise<void>)(sender, {});
  }

  /** The owner each root copy was started under, in call order. */
  function rootCopyOwners(): CopyTreeOperationOwner[] {
    return rootCopyMock.generateWorkspaceRootContext.mock.calls.map(
      (args) => args[4] as CopyTreeOperationOwner
    );
  }

  it("scopes a cancel-all's root-copy sweep to the view's own workspace, alongside the hosts'", async () => {
    bindView(SCRATCH.id);
    await handler()(sender, {});
    bindView(PROJECT.id);
    await handler()(sender, {});
    const [scratchCopy, projectCopy] = rootCopyOwners();

    await cancelAll();

    expect(rootCopyMock.cancelAllWorkspaceRootContext).toHaveBeenCalledTimes(1);
    expect(worktreeService.cancelAllContext).toHaveBeenCalledTimes(1);
    const matches = rootCopyMock.cancelAllWorkspaceRootContext.mock
      .calls[0]![0] as CopyTreeOwnerPredicate;
    expect(matches(projectCopy!)).toBe(true);
    expect(matches(scratchCopy!)).toBe(false);
    expect(worktreeService.cancelAllContext.mock.calls[0]![0]).toBe(matches);
  });

  it("matches a scratch's root copies to a cancel-all from the scratch's own view", async () => {
    bindView(SCRATCH.id);
    await handler()(sender, {});
    const [scratchCopy] = rootCopyOwners();

    await cancelAll();

    const matches = rootCopyMock.cancelAllWorkspaceRootContext.mock
      .calls[0]![0] as CopyTreeOwnerPredicate;
    expect(matches(scratchCopy!)).toBe(true);
  });

  it("cancels nothing for a view bound to no workspace, whatever the current project", async () => {
    bindView(null);
    projectStoreMock.getCurrentProjectId.mockReturnValue(PROJECT.id);

    await cancelAll();

    expect(rootCopyMock.cancelAllWorkspaceRootContext).not.toHaveBeenCalled();
    expect(worktreeService.cancelAllContext).not.toHaveBeenCalled();
  });
});

describe("context injection paste boundary (#15629)", () => {
  const PROJECT_ID = "f0e1d2c3".repeat(8);
  const PASTE_START = "\x1b[200~";
  const PASTE_END = "\x1b[201~";

  let writes: string[];
  let ptyClient: {
    hasTerminal: ReturnType<typeof vi.fn>;
    isAssistantTerminal: ReturnType<typeof vi.fn>;
    getTerminalInfo: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  function register(content: string, worktree: Record<string, unknown> = {}) {
    browserWindowMock.fromWebContents.mockReturnValue({ id: 7, isDestroyed: () => false });
    ipcMainMock.handle.mockClear();
    writes = [];
    ptyClient = {
      hasTerminal: vi.fn(() => true),
      isAssistantTerminal: vi.fn(() => false),
      getTerminalInfo: vi.fn(async () => PASTE_READY_AGENT),
      write: vi.fn((_id: string, data: string) => {
        writes.push(data);
      }),
    };
    const generateContext = vi.fn(async () => ({ content, fileCount: 3 }));
    registerCopyTreeHandlers({
      mainWindow: {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: vi.fn() },
      },
      ptyClient,
      worktreeService: {
        getAllStatesForProjectAsync: vi.fn(async () => [
          { id: "wt-1", path: "/repos/daintree", branch: "main", ...worktree },
        ]),
        generateContext,
        testConfig: vi.fn(),
        getContextFileTree: vi.fn(),
        cancelAllContext: vi.fn(),
      },
      // A cancel-all reaches only its caller's own runs, so the view is bound.
      projectViewManager: { getProjectIdForWebContents: () => PROJECT_ID },
    } as never);
    return generateContext;
  }

  function inject(payload: Record<string, unknown> = {}) {
    return getInvokeHandler(CHANNELS.COPYTREE_INJECT)(mockSender, {
      terminalId: "t-1",
      worktreeId: "wt-1",
      ...payload,
    }) as Promise<{ fileCount: number; error?: string }>;
  }

  function cancel(injectionId: string) {
    return getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(mockSender, { injectionId });
  }

  function count(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  // Plugin-agent admission reads the foreground process, which Windows can't
  // supply; pinned so these cases mean the same thing on every runner.
  const originalPlatform = process.platform;

  afterEach(() => {
    vi.useRealTimers();
    disposeLifecycleLedger();
    Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
  });

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux", writable: true });
    vi.clearAllMocks();
    _resetRateLimitQueuesForTest();
    copyTreeHistoryMock.recordCopyTreeRun.mockReset().mockResolvedValue(undefined);
    projectStoreMock.getCurrentProjectId.mockReturnValue(PROJECT_ID);
    projectStoreMock.getProjectById.mockReturnValue({
      id: PROJECT_ID,
      path: "/repos/daintree",
      status: "active",
    });
    projectStoreMock.getProjectSettings.mockReset();
  });

  it("delivers an XML bundle as one bracketed paste with nothing outside the wrapper", async () => {
    const bundle = '<file path="build.sh">\nrm -rf dist\nmake all\n</file>\n';
    register(bundle);

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    const written = writes.join("");
    expect(written).toBe(`${PASTE_START}${bundle}${PASTE_END}`);
  });

  it("turns control bytes in a Markdown bundle into visible text", async () => {
    const bundle = "## notes.txt\n\n```\nbefore\x1b[201~after\x03 rest\x7f\x1b[2J\r\n```\n";
    register(bundle);

    const result = await inject({ options: { format: "markdown" } });

    expect(result).not.toHaveProperty("error");
    // CR stays: inside the wrapper it is the line separator, read as data.
    expect(writes.join("")).toBe(
      `${PASTE_START}## notes.txt\n\n\`\`\`\nbefore␛[201~after␃ rest␡␛[2J\r\n\`\`\`\n${PASTE_END}`
    );
  });

  it("keeps the remote-compute block inside the same paste", async () => {
    register("<files/>\n", {
      resourceStatus: { lastStatus: "ready", endpoint: "10.0.0.5:22", provider: "acme" },
      resourceConnectCommand: "ssh dev@10.0.0.5",
    });

    await inject();

    const written = writes.join("");
    expect(count(written, PASTE_START)).toBe(1);
    expect(count(written, PASTE_END)).toBe(1);
    expect(written.startsWith(`${PASTE_START}<files/>\n`)).toBe(true);
    expect(written.endsWith(PASTE_END)).toBe(true);
    expect(written).toContain("ssh dev@10.0.0.5");
  });

  it("closes the paste and writes no more of the bundle once cancelled between chunks", async () => {
    const bundle = `${"a".repeat(5000)}\n${"b".repeat(5000)}\n${"c".repeat(5000)}\n`;
    register(bundle);
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) void cancel("inj-1");
    });

    const result = await inject({ injectionId: "inj-1" });

    expect(result).toMatchObject({ fileCount: 0, error: "Injection cancelled" });
    expect(writes).toEqual([PASTE_START, bundle.slice(0, 4096), PASTE_END]);
    expect(ptyClient.write.mock.calls.map((call) => call[4])).toEqual(
      Array(3).fill({ source: "daintree" })
    );
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("stops the same way when every injection is cancelled at once", async () => {
    const bundle = "q".repeat(12_000);
    register(bundle);
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) void getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(mockSender, {});
    });

    const result = await inject({ injectionId: "inj-all" });

    expect(result.error).toBe("Injection cancelled");
    expect(writes).toEqual([PASTE_START, bundle.slice(0, 4096), PASTE_END]);
  });

  it("reports a cancel that lands after the last chunk as cancelled, still closing the paste", async () => {
    register("z".repeat(100));
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (data.startsWith("z")) void cancel("inj-last");
    });

    const result = await inject({ injectionId: "inj-last" });

    expect(result.error).toBe("Injection cancelled");
    expect(writes).toEqual([PASTE_START, "z".repeat(100), PASTE_END]);
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("never opens a paste on a terminal that went away after admission", async () => {
    register("<files/>\n");
    // The first read is the pre-generation existence check; every later one
    // sees the terminal gone.
    ptyClient.hasTerminal.mockReturnValueOnce(true).mockReturnValue(false);

    const result = await inject();

    expect(result.error).toBe("Terminal closed during injection");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("never hands the rest of the paste to a same-id respawn", async () => {
    const bundle = "r".repeat(12_000);
    register(bundle);
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) getLifecycleLedger().recordLaunch("t-1", {});
    });

    const result = await inject();

    expect(result.error).toBe("Terminal closed during injection");
    expect(writes).toEqual([PASTE_START, bundle.slice(0, 4096)]);
  });

  it("writes nothing more once the terminal exits mid-delivery", async () => {
    const bundle = "x".repeat(12_000);
    register(bundle);
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) ptyClient.hasTerminal.mockReturnValue(false);
    });

    const result = await inject();

    expect(result.error).toBe("Terminal closed during injection");
    expect(writes).toEqual([PASTE_START, bundle.slice(0, 4096)]);
  });

  it("keeps surrogate pairs whole across chunk boundaries", async () => {
    const bundle = `${"a".repeat(4095)}😀${"b".repeat(10)}`;
    register(bundle);

    await inject();

    for (const chunk of writes) {
      const last = chunk.charCodeAt(chunk.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
    expect(writes.join("")).toBe(`${PASTE_START}${bundle}${PASTE_END}`);
  });
  // Reads: the target's pin before generation, then at most one admission
  // read. A terminal the host says has no live PTY is refused at the pin.
  it.each([
    ["a shell", { hasPty: true, bracketedPasteMode: true }, "not a shell", 2],
    [
      "a shell an agent exited back to",
      { hasPty: true, launchAgentId: "claude", everDetectedAgent: true, bracketedPasteMode: true },
      "not a shell",
      2,
    ],
    ["an exited terminal", { hasPty: false, detectedAgentId: "claude" }, "no longer exists", 1],
    ["a terminal the host doesn't know", null, "no longer exists", 2],
  ])("refuses %s at once, without writing a byte", async (_label, info, message, reads) => {
    register('<file path="run.sh">\nrm -rf ~/work\n</file>\n');
    ptyClient.getTerminalInfo.mockResolvedValue(info);

    const result = await inject();

    expect(result.error).toContain(message);
    expect(result.fileCount).toBe(0);
    expect(ptyClient.getTerminalInfo).toHaveBeenCalledTimes(reads);
    expect(ptyClient.write).not.toHaveBeenCalled();
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an agent with bracketed paste off",
      { hasPty: true, detectedAgentId: "claude", bracketedPasteMode: false },
      "accepting pasted text",
    ],
    ["an agent the host has no mode for", { hasPty: true, detectedAgentId: "claude" }, "accepting"],
    [
      "an agent launch the host never sees start",
      { hasPty: true, launchAgentId: "claude", bracketedPasteMode: true },
      "not a shell",
    ],
    [
      "a plugin agent with bracketed paste off",
      { hasPty: true, launchAgentId: "acme-agent", ptyForegroundProcess: "acme-agent" },
      "accepting pasted text",
    ],
    [
      "a plugin agent's launch whose shell is in the foreground",
      {
        hasPty: true,
        launchAgentId: "acme-agent",
        ptyForegroundProcess: "-zsh",
        bracketedPasteMode: true,
      },
      "not a shell",
    ],
    [
      "a plugin agent's launch with no foreground process to show",
      { hasPty: true, launchAgentId: "acme-agent", bracketedPasteMode: true },
      "not a shell",
    ],
  ])("waits out %s, then refuses without writing a byte", async (_label, info, message) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    register("<files/>\n");
    ptyClient.getTerminalInfo.mockResolvedValue(info);

    let settled = false;
    const pending = inject().finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(settled).toBe(false);
    expect(ptyClient.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;

    expect(result.error).toContain(message);
    expect(ptyClient.getTerminalInfo.mock.calls.length).toBeGreaterThan(2);
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("pastes once a just-launched agent is detected and turns bracketed paste on", async () => {
    register("<files/>\n");
    // The first answer pins the target before generation, with no agent yet.
    ptyClient.getTerminalInfo
      .mockResolvedValueOnce({ hasPty: true, launchAgentId: "claude" })
      .mockResolvedValueOnce({ hasPty: true, launchAgentId: "claude" })
      .mockResolvedValueOnce({ hasPty: true, launchAgentId: "claude", detectedAgentId: "claude" })
      .mockResolvedValue({ ...PASTE_READY_AGENT, launchAgentId: "claude" });

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    expect(ptyClient.getTerminalInfo).toHaveBeenCalledTimes(4);
    expect(writes.join("")).toBe(`${PASTE_START}<files/>\n${PASTE_END}`);
  });

  it("has no foreground process to trust for a plugin agent on Windows", () => {
    // node-pty reports the terminal name there, which no shell check would catch.
    const info = {
      hasPty: true,
      launchAgentId: "acme-agent",
      ptyForegroundProcess: "xterm-256color",
      bracketedPasteMode: true,
    } as TerminalInfoPayload;

    expect(judgePasteDestination(info, "win32")).toMatchObject({ reason: expect.any(String) });
    expect(judgePasteDestination(info, "darwin")).toBeNull();
    expect(judgePasteDestination({ ...info, detectedAgentId: "claude" }, "win32")).toBeNull();
  });

  it("takes a plugin-contributed agent on its launch, which the host can't detect", async () => {
    register("<files/>\n");
    ptyClient.getTerminalInfo.mockResolvedValue({
      hasPty: true,
      launchAgentId: "acme-agent",
      ptyForegroundProcess: "acme-agent",
      bracketedPasteMode: true,
    });

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    expect(writes.join("")).toBe(`${PASTE_START}<files/>\n${PASTE_END}`);
  });

  it("judges the destination after generation, when the agent may have exited", async () => {
    const generateContext = register("<files/>\n");
    generateContext.mockImplementation(async () => {
      ptyClient.getTerminalInfo.mockResolvedValue({ hasPty: true, bracketedPasteMode: false });
      return { content: "<files/>\n", fileCount: 3 };
    });

    const result = await inject();

    expect(result.error).toBeTruthy();
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("writes nothing when cancelled while the destination is being checked", async () => {
    register("<files/>\n");
    // The pin answers first; the cancel lands during the admission read.
    ptyClient.getTerminalInfo
      .mockResolvedValueOnce(PASTE_READY_AGENT)
      .mockImplementation(async () => {
        await cancel("inj-2");
        return PASTE_READY_AGENT;
      });

    const result = await inject({ injectionId: "inj-2" });

    expect(result.error).toBe("Injection cancelled");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("drops the remote-compute block when cancelled after the last bundle chunk", async () => {
    register("x".repeat(100), {
      resourceStatus: { lastStatus: "ready", endpoint: "10.0.0.5:22", provider: "acme" },
      resourceConnectCommand: "ssh dev@10.0.0.5",
    });
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (data.startsWith("x")) void cancel("inj-3");
    });

    const result = await inject({ injectionId: "inj-3" });

    expect(result.error).toBe("Injection cancelled");
    expect(writes).toEqual([PASTE_START, "x".repeat(100), PASTE_END]);
  });

  it("stops at a write that throws, closes the paste once, and reports the failure", async () => {
    register("y".repeat(12_000));
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) throw new Error("host gone");
    });

    const result = await inject();

    expect(result.error).toContain("host gone");
    expect(writes).toHaveLength(3);
    expect(writes[2]).toBe(PASTE_END);
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });
});

describe("context injection into a locked pane or a changed target (#15644)", () => {
  const PROJECT_ID = "a1b2c3d4".repeat(8);
  const PASTE_START = "\x1b[200~";
  const PASTE_END = "\x1b[201~";
  const BUNDLE = "k".repeat(12_000);

  let writes: string[];
  let ptyClient: {
    hasTerminal: ReturnType<typeof vi.fn>;
    isAssistantTerminal: ReturnType<typeof vi.fn>;
    getTerminalInfo: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let generateContext: ReturnType<typeof vi.fn>;

  function register(content = BUNDLE) {
    browserWindowMock.fromWebContents.mockReturnValue({ id: 7, isDestroyed: () => false });
    ipcMainMock.handle.mockClear();
    writes = [];
    ptyClient = {
      hasTerminal: vi.fn(() => true),
      isAssistantTerminal: vi.fn(() => false),
      getTerminalInfo: vi.fn(async () => ({ ...PASTE_READY_AGENT, agentIncarnation: 0 })),
      write: vi.fn((_id: string, data: string) => {
        writes.push(data);
      }),
    };
    generateContext = vi.fn(async () => ({ content, fileCount: 3 }));
    registerCopyTreeHandlers({
      mainWindow: {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: vi.fn() },
      },
      ptyClient,
      worktreeService: {
        getAllStatesForProjectAsync: vi.fn(async () => [
          { id: "wt-1", path: "/repos/daintree", branch: "main" },
        ]),
        generateContext,
        testConfig: vi.fn(),
        getContextFileTree: vi.fn(),
        cancelAllContext: vi.fn(),
      },
      // A cancel-all reaches only its caller's own runs, so the view is bound.
      projectViewManager: { getProjectIdForWebContents: () => PROJECT_ID },
    } as never);
  }

  function inject(injectionId = "inj-lock") {
    return getInvokeHandler(CHANNELS.COPYTREE_INJECT)(mockSender, {
      terminalId: "t-1",
      worktreeId: "wt-1",
      injectionId,
    }) as Promise<{ fileCount: number; error?: string }>;
  }

  function stop(injectionId: string, reason?: "input-locked") {
    return getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(mockSender, {
      injectionId,
      ...(reason ? { reason } : {}),
    });
  }

  /** Hold generation open until the test lets it finish. */
  function holdGeneration(): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    generateContext.mockImplementation(async () => {
      await gate;
      return { content: BUNDLE, fileCount: 3 };
    });
    return release;
  }

  function agentDetected(agentType: string, agentIncarnation: number) {
    events.emit("agent:detected", {
      terminalId: "t-1",
      agentType,
      processName: agentType,
      timestamp: Date.now(),
      agentIncarnation,
    });
  }

  function agentExited(agentType: string) {
    events.emit("agent:exited", {
      terminalId: "t-1",
      agentType,
      timestamp: Date.now(),
      exitKind: "subcommand",
    });
  }

  afterEach(() => {
    disposeLifecycleLedger();
    contextInjectionTracker.onProjectSwitch();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _resetRateLimitQueuesForTest();
    copyTreeHistoryMock.recordCopyTreeRun.mockReset().mockResolvedValue(undefined);
    projectStoreMock.getCurrentProjectId.mockReturnValue(PROJECT_ID);
    projectStoreMock.getProjectById.mockReturnValue({
      id: PROJECT_ID,
      path: "/repos/daintree",
      status: "active",
    });
    projectStoreMock.getProjectSettings.mockReset();
  });

  it("writes nothing and says the pane was locked when the lock lands during generation", async () => {
    register();
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    await stop("inj-lock", "input-locked");
    release();
    const result = await pending;

    expect(result.error).toContain("input was locked");
    expect(result.error).not.toBe("Injection cancelled");
    expect(result.fileCount).toBe(0);
    expect(ptyClient.write).not.toHaveBeenCalled();
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("writes no more of the bundle after a lock between chunks, closing the paste once", async () => {
    register();
    let lockedAt = -1;
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) {
        lockedAt = writes.length;
        void stop("inj-lock", "input-locked");
      }
    });

    const result = await inject();

    expect(result.error).toContain("input was locked");
    const afterLock = writes.slice(lockedAt);
    expect(afterLock).toEqual([PASTE_END]);
    expect(writes).toEqual([PASTE_START, BUNDLE.slice(0, 4096), PASTE_END]);
    expect(copyTreeHistoryMock.recordCopyTreeRun).not.toHaveBeenCalled();
  });

  it("keeps the lock as the reason when every injection is cancelled after it", async () => {
    register();
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) {
        void stop("inj-lock", "input-locked");
        void getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(mockSender, {});
      }
    });

    const result = await inject();

    expect(result.error).toContain("input was locked");
  });

  it("refuses a lock reason that names no injection rather than cancelling every run", async () => {
    register();
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) {
        void getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(mockSender, { reason: "input-locked" });
      }
    });

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    expect(writes.join("")).toBe(`${PASTE_START}${BUNDLE}${PASTE_END}`);
  });

  it("generates nothing for a stop that reached main before its injection did", async () => {
    register();
    // Cancel is lease-free and inject waits on the driver lease, so the stop
    // can overtake it.
    await stop("inj-early", "input-locked");

    const result = await inject("inj-early");

    expect(result.error).toContain("input was locked");
    expect(generateContext).not.toHaveBeenCalled();
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it.each([
    ["a different agent", { ...PASTE_READY_AGENT, detectedAgentId: "codex", agentIncarnation: 0 }],
    ["the same agent relaunched", { ...PASTE_READY_AGENT, agentIncarnation: 1 }],
    ["the shell the agent exited to", { hasPty: true, bracketedPasteMode: true }],
  ])("writes nothing to %s found after generation", async (_label, after) => {
    register();
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    ptyClient.getTerminalInfo.mockResolvedValue(after);
    release();
    const result = await pending;

    expect(result.error).toBe("Injection stopped: the agent it was for is no longer running there");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("writes nothing when the agent exits and another starts during generation", async () => {
    register();
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    // The host's answer afterwards looks like the original agent, so only the
    // events between the two reads show the swap.
    agentExited("claude");
    agentDetected("claude", 0);
    release();
    const result = await pending;

    expect(result.error).toContain("no longer running");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("refuses a same-id respawn from generation at once, never waiting on its startup", async () => {
    register();
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    getLifecycleLedger().recordLaunch("t-1", {});
    // The successor is still starting, which on its own would be waited out.
    ptyClient.getTerminalInfo.mockResolvedValue({ hasPty: true, launchAgentId: "claude" });
    release();
    const result = await pending;

    expect(result.error).toBe("Terminal closed during injection");
    expect(ptyClient.getTerminalInfo).toHaveBeenCalledTimes(2);
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("delivers to a launch the host hadn't spawned yet when the pin was taken", async () => {
    register("<files/>\n");
    // `hasTerminal` counts a pending spawn; the host answers null until it exists.
    ptyClient.getTerminalInfo.mockResolvedValueOnce(null);

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    expect(writes.join("")).toBe(`${PASTE_START}<files/>\n${PASTE_END}`);
  });

  it("gives nothing to a successor when an unpinned agent exits during generation", async () => {
    register();
    // A failed read leaves nothing pinned, but the agent was there all along.
    ptyClient.getTerminalInfo.mockResolvedValueOnce(null);
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    agentExited("claude");
    agentDetected("codex", 1);
    ptyClient.getTerminalInfo.mockResolvedValue({
      ...PASTE_READY_AGENT,
      detectedAgentId: "codex",
      agentIncarnation: 1,
    });
    release();
    const result = await pending;

    expect(result.error).toContain("no longer running");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("generates nothing for a lock that overtook its inject across a project switch", async () => {
    register();
    await stop("inj-switch", "input-locked");
    contextInjectionTracker.onProjectSwitch();

    const result = await inject("inj-switch");

    expect(result.error).toContain("input was locked");
    expect(generateContext).not.toHaveBeenCalled();
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("keeps a lock recorded during generation through a project switch", async () => {
    register();
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    await stop("inj-lock", "input-locked");
    contextInjectionTracker.onProjectSwitch();
    release();
    const result = await pending;

    expect(result.error).toContain("input was locked");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("hands no terminator to a successor when a lock and the agent's exit land together", async () => {
    register();
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) {
        void stop("inj-lock", "input-locked");
        agentExited("claude");
      }
    });

    const result = await inject();

    expect(result.error).toContain("input was locked");
    expect(writes).toEqual([PASTE_START, BUNDLE.slice(0, 4096)]);
  });

  it("stops between chunks when the agent exits, with no terminator for its shell", async () => {
    register();
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) agentExited("claude");
    });

    const result = await inject();

    expect(result.error).toContain("no longer running");
    // The opener went to the agent that left; its shell never saw a paste open.
    expect(writes).toEqual([PASTE_START, BUNDLE.slice(0, 4096)]);
  });

  it("takes the first agent seen as the owner of a target that had none, and holds it", async () => {
    register();
    ptyClient.getTerminalInfo.mockResolvedValueOnce({ hasPty: true, launchAgentId: "claude" });
    const release = holdGeneration();

    const pending = inject();
    await vi.waitFor(() => expect(generateContext).toHaveBeenCalled());
    agentDetected("claude", 0);
    agentDetected("gemini", 0);
    release();
    const result = await pending;

    expect(result.error).toContain("no longer running");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("still delivers to a just-launched agent first detected during generation", async () => {
    register("<files/>\n");
    ptyClient.getTerminalInfo.mockResolvedValueOnce({ hasPty: true, launchAgentId: "claude" });
    const release = holdGeneration();
    generateContext.mockImplementation(async () => {
      agentDetected("claude", 0);
      release();
      return { content: "<files/>\n", fileCount: 3 };
    });

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    expect(writes.join("")).toBe(`${PASTE_START}<files/>\n${PASTE_END}`);
  });

  it("ignores another terminal's agent events", async () => {
    register();
    ptyClient.write.mockImplementation((_id: string, data: string) => {
      writes.push(data);
      if (writes.length === 2) {
        events.emit("agent:exited", { terminalId: "t-2", agentType: "claude", timestamp: 0 });
      }
    });

    const result = await inject();

    expect(result).not.toHaveProperty("error");
    expect(writes.join("")).toBe(`${PASTE_START}${BUNDLE}${PASTE_END}`);
  });
});

describe("an id-less cancel stays within the caller's project (#16275)", () => {
  const PROJECT_A = { id: "proj-a", path: nodePath.resolve("/repos/a"), status: "active" };
  const PROJECT_B = { id: "proj-b", path: nodePath.resolve("/repos/b"), status: "active" };
  const senderA = { sender: { id: 11 } } as never;
  const senderB = { sender: { id: 12 } } as never;
  /** A second window on project A. */
  const senderA2 = { sender: { id: 13 } } as never;
  const bindings = new Map<number, string>([
    [11, PROJECT_A.id],
    [12, PROJECT_B.id],
    [13, PROJECT_A.id],
  ]);

  let releases: Array<() => void>;
  let inFlight: Array<Promise<unknown>>;
  let worktreeService: {
    getAllStatesForProjectAsync: Mock;
    generateContext: Mock;
    testConfig: Mock;
    getContextFileTree: Mock;
    cancelAllContext: Mock;
  };

  function worktreeOf(project: { path: string }) {
    return { id: nodePath.join(project.path, "wt"), path: project.path, branch: "main" };
  }

  function remoteEndpoint(projectId: string): ClientEndpoint {
    return {
      endpointId: `remote:s1:${projectId}`,
      clientId: "client-remote",
      projectId,
      kind: "remote-view",
      handle: -7,
      send: vi.fn(),
      request: vi.fn(),
      onClose: () => ({ dispose: () => undefined }),
      isClosed: () => false,
    } as unknown as ClientEndpoint;
  }

  function cancelFromRemote(endpoint: ClientEndpoint, payload: Record<string, unknown>) {
    return getIpcDispatcher().invokeForEndpoint(
      {
        endpoint,
        client: {
          clientId: endpoint.clientId,
          clientName: "b",
          platform: "darwin",
          kind: "remote",
        },
      },
      CHANNELS.COPYTREE_CANCEL,
      [payload]
    );
  }

  /** Inject from `sender` into its project's worktree, with generation held until released. */
  function heldInject(sender: never, project: { path: string }, terminalId: string, id: string) {
    let started!: () => void;
    const generating = new Promise<void>((resolve) => (started = resolve));
    worktreeService.generateContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ content: "<files/>\n", fileCount: 1 }));
          started();
        })
    );
    const result = getInvokeHandler(CHANNELS.COPYTREE_INJECT)(sender, {
      terminalId,
      worktreeId: worktreeOf(project).id,
      injectionId: id,
    }) as Promise<{ fileCount: number; error?: string }>;
    inFlight.push(result);
    // A run that ends before generating would otherwise leave the test waiting.
    const endedEarly = result.then((settled) => {
      throw new Error(`inject ended before generating: ${settled.error}`);
    });
    return { result, generating: Promise.race([generating, endedEarly]) };
  }

  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux", writable: true });
    vi.clearAllMocks();
    _resetRateLimitQueuesForTest();
    releases = [];
    inFlight = [];
    browserWindowMock.fromWebContents.mockReturnValue({ id: 7, isDestroyed: () => false });
    windowRefMock.getProjectViewManager.mockReturnValue(null);
    copyTreeHistoryMock.recordCopyTreeRun.mockReset().mockResolvedValue(undefined);
    projectStoreMock.getCurrentProjectId.mockReturnValue(PROJECT_A.id);
    projectStoreMock.getProjectById.mockImplementation(
      (id) => [PROJECT_A, PROJECT_B].find((project) => project.id === id) ?? null
    );
    projectStoreMock.getProjectSettings.mockResolvedValue({ excludedPaths: [] });
    ipcMainMock.handle.mockClear();
    worktreeService = {
      getAllStatesForProjectAsync: vi.fn(async (projectPath: string) => [
        worktreeOf({ path: projectPath }),
      ]),
      generateContext: vi.fn(),
      testConfig: vi.fn(),
      getContextFileTree: vi.fn(),
      cancelAllContext: vi.fn(),
    };
    registerCopyTreeHandlers({
      mainWindow: { isDestroyed: () => false, webContents: { isDestroyed: () => false } },
      ptyClient: {
        hasTerminal: vi.fn(() => true),
        isAssistantTerminal: vi.fn(() => false),
        getTerminalInfo: vi.fn(async () => PASTE_READY_AGENT),
        write: vi.fn(),
      },
      worktreeService,
      projectViewManager: { getProjectIdForWebContents: (id: number) => bindings.get(id) ?? null },
    } as never);
    getIpcDispatcher().setInvokeEnveloper(async (_channel, _args, call) =>
      wrapSuccess(await call())
    );
  });

  afterEach(async () => {
    // Settled before the shared tracker and ledger move on, even after a failed assertion.
    for (const release of releases) release();
    await Promise.allSettled(inFlight);
    getIpcDispatcher().setInvokeEnveloper(null);
    disposeLifecycleLedger();
    Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
  });

  it("leaves another project's injection running", async () => {
    const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
    await a.generating;

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderB, {});
    releases.shift()!();

    expect(await a.result).not.toHaveProperty("error");
  });

  it("still stops the caller's own project's injection", async () => {
    const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
    const b = heldInject(senderB, PROJECT_B, "t-b", "inj-b");
    await Promise.all([a.generating, b.generating]);

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderA, {});
    for (const release of releases.splice(0)) release();

    expect((await a.result).error).toBe("Injection cancelled");
    expect(await b.result).not.toHaveProperty("error");
  });

  it("keeps a remote view's sweep out of a project it isn't viewing", async () => {
    const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
    await a.generating;

    await cancelFromRemote(remoteEndpoint(PROJECT_B.id), {});
    releases.shift()!();

    expect(await a.result).not.toHaveProperty("error");
  });

  it("still cancels by injection id", async () => {
    const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
    await a.generating;

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderA, { injectionId: "inj-a" });
    releases.shift()!();

    expect((await a.result).error).toBe("Injection cancelled");
  });

  it("cancels nothing for a view bound to no workspace, whatever the current project", async () => {
    const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
    await a.generating;

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)({ sender: { id: 99 } }, {});
    releases.shift()!();

    expect(await a.result).not.toHaveProperty("error");
    expect(worktreeService.cancelAllContext).not.toHaveBeenCalled();
  });

  it("lets any view of the project stop its runs when no lease service runs", async () => {
    const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
    await a.generating;

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderA2, {});
    releases.shift()!();

    expect((await a.result).error).toBe("Injection cancelled");
  });

  it("never claims a run for the global current project", async () => {
    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderA, {});
    const projectACancel = worktreeService.cancelAllContext.mock
      .calls[0]![0] as CopyTreeOwnerPredicate;
    // Re-registered with no view binding at all: the run resolves its
    // worktree through the current project, A, but must not belong to it.
    ipcMainMock.handle.mockClear();
    registerCopyTreeHandlers({
      mainWindow: { isDestroyed: () => false, webContents: { isDestroyed: () => false } },
      worktreeService,
    } as never);
    worktreeService.generateContext.mockResolvedValue({ content: "", fileCount: 0, error: "x" });

    await getInvokeHandler(CHANNELS.COPYTREE_GENERATE)(senderA, {
      worktreeId: worktreeOf(PROJECT_A).id,
    });

    expect(worktreeService.generateContext).toHaveBeenCalledTimes(1);
    const unscoped = worktreeService.generateContext.mock.calls[0]![4] as CopyTreeOperationOwner;
    expect(projectACancel(unscoped)).toBe(false);
  });

  it("stamps generations with their caller, so only that project's cancel-all matches them", async () => {
    worktreeService.generateContext.mockResolvedValue({ content: "", fileCount: 0, error: "x" });
    const generate = getInvokeHandler(CHANNELS.COPYTREE_GENERATE);
    await generate(senderA, { worktreeId: worktreeOf(PROJECT_A).id });
    await generate(senderB, { worktreeId: worktreeOf(PROJECT_B).id });
    const [ownerA, ownerB] = worktreeService.generateContext.mock.calls.map(
      (args) => args[4] as CopyTreeOperationOwner
    );

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderB, {});

    const matches = worktreeService.cancelAllContext.mock.calls[0]![0] as CopyTreeOwnerPredicate;
    expect(matches(ownerB!)).toBe(true);
    expect(matches(ownerA!)).toBe(false);
  });

  it("stamps the caller on listings and config tests, so a cancel-all reaches them", async () => {
    worktreeService.getContextFileTree.mockResolvedValue([]);
    worktreeService.testConfig.mockResolvedValue({ includedFiles: 0, includedSize: 0 });
    await getInvokeHandler(CHANNELS.COPYTREE_GET_FILE_TREE)(senderA, {
      worktreeId: worktreeOf(PROJECT_A).id,
    });
    await getInvokeHandler(CHANNELS.COPYTREE_TEST_CONFIG)(senderA, {
      worktreeId: worktreeOf(PROJECT_A).id,
    });
    const listing = worktreeService.getContextFileTree.mock.calls[0]![4] as CopyTreeOperationOwner;
    const config = worktreeService.testConfig.mock.calls[0]![2] as CopyTreeOperationOwner;

    await getInvokeHandler(CHANNELS.COPYTREE_CANCEL)(senderA, {});

    const matches = worktreeService.cancelAllContext.mock.calls[0]![0] as CopyTreeOwnerPredicate;
    expect(matches(listing)).toBe(true);
    expect(matches(config)).toBe(true);
  });

  describe("while a drive lease service runs", () => {
    /** `${projectId} ${endpointId}` for each endpoint that drives a project. */
    let driving: Set<string>;

    beforeEach(() => {
      driving = new Set();
      _resetDriveLeaseServiceForTesting({
        isDriving: (projectId: string, endpoint: { endpointId: string }) =>
          driving.has(`${projectId} ${endpoint.endpointId}`),
        dispose: () => undefined,
      } as never);
    });

    afterEach(() => {
      _resetDriveLeaseServiceForTesting(null);
    });

    it("lets a view watching the project stop only its own runs, whatever else it drives", async () => {
      const watcher = remoteEndpoint(PROJECT_A.id);
      driving.add(`${PROJECT_B.id} ${watcher.endpointId}`);
      const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
      await a.generating;
      worktreeService.generateContext.mockResolvedValueOnce({ content: "", fileCount: 0 });
      await getIpcDispatcher().invokeForEndpoint(
        {
          endpoint: watcher,
          client: {
            clientId: watcher.clientId,
            clientName: "b",
            platform: "darwin",
            kind: "remote",
          },
        },
        CHANNELS.COPYTREE_GENERATE,
        [{ worktreeId: worktreeOf(PROJECT_A).id }]
      );
      const [localOwner, watcherOwner] = worktreeService.generateContext.mock.calls.map(
        (args) => args[4] as CopyTreeOperationOwner
      );

      await cancelFromRemote(watcher, {});
      releases.shift()!();

      expect(await a.result).not.toHaveProperty("error");
      const matches = worktreeService.cancelAllContext.mock.calls[0]![0] as CopyTreeOwnerPredicate;
      expect(matches(watcherOwner!)).toBe(true);
      expect(matches(localOwner!)).toBe(false);
    });

    it("lets the project's driver stop every run in it, and none elsewhere", async () => {
      const driver = remoteEndpoint(PROJECT_A.id);
      driving.add(`${PROJECT_A.id} ${driver.endpointId}`);
      const a = heldInject(senderA, PROJECT_A, "t-a", "inj-a");
      const b = heldInject(senderB, PROJECT_B, "t-b", "inj-b");
      await Promise.all([a.generating, b.generating]);

      await cancelFromRemote(driver, {});
      for (const release of releases.splice(0)) release();

      expect((await a.result).error).toBe("Injection cancelled");
      expect(await b.result).not.toHaveProperty("error");
    });
  });
});
