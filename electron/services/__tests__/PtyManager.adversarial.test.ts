import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import type { PtyHostSpawnOptions } from "../../../shared/types/pty-host.js";
import type { TerminalFirstPrompt } from "../../../shared/types/panel.js";
import type { TerminalInputWritten } from "../../../shared/types/terminalInputWriter.js";

const shared = vi.hoisted(() => ({
  terminals: new Map<string, MockTerminalProcess>(),
  created: [] as MockTerminalProcess[],
  eventsEmit: vi.fn(),
  computeSpawnContext: vi.fn(),
  acquirePtyProcess: vi.fn(),
  agentTransitionState: vi.fn(),
  agentEmitKilled: vi.fn(),
  disposeSerializer: vi.fn(),
  deleteSessionFile: vi.fn(),
  flushPendingSessionWritesSync: vi.fn(),
  persistAgentSession: vi.fn(),
  execFileSync: vi.fn(),
  readlinkSync: vi.fn(),
}));

interface SpawnOptionsShape extends PtyHostSpawnOptions {
  kind: "terminal" | "agent";
  spawnedAt?: number;
}

interface TerminalCallbacks {
  emitData: (id: string, data: string | Uint8Array) => void;
  onExit: (id: string, exitCode: number) => void;
  openGracefulCapture?: (
    id: string
  ) => { shouldDiscard(data: string): boolean; close(): void } | null;
  onFirstPromptWritten?: (id: string, firstPrompt: TerminalFirstPrompt) => void;
  onInputWritten?: (id: string, input: TerminalInputWritten) => void;
}

type MockPtyProcess = Pick<IPty, "kill" | "pid" | "cols" | "rows" | "process"> & {
  ptsName?: string;
};

interface TerminalInfoShape {
  id: string;
  cwd: string;
  cols: number;
  rows: number;
  kind: string;
  launchAgentId?: string;
  projectId?: string;
  spawnedAt: number;
  isExited: boolean;
  wasKilled: boolean;
  semanticBuffer: string[];
  restartCount: number;
  shell?: string;
  title?: string;
  worktreeId?: string;
  agentState?: string;
  lastInputTime?: number;
  lastOutputTime?: number;
  lastStateChange?: number;
  detectedAgentId?: string;
  analysisEnabled?: boolean;
  exitCode?: number;
  spawnArgs?: string[];
  agentLaunchFlags?: string[];
  agentModelId?: string;
  ptyProcess?: MockPtyProcess;
}

class MockTerminalProcess {
  id: string;
  info: TerminalInfoShape;
  callbacks: TerminalCallbacks;
  ptyProcess: MockPtyProcess;
  kill = vi.fn((_reason?: string) => {
    this.info.wasKilled = true;
  });
  resize = vi.fn((cols: number, rows: number) => {
    const unchanged = this.info.cols === cols && this.info.rows === rows;
    this.info.cols = cols;
    this.info.rows = rows;
    return {
      requestedCols: cols,
      requestedRows: rows,
      appliedCols: cols,
      appliedRows: rows,
      outcome: unchanged ? ("unchanged" as const) : ("applied" as const),
    };
  });
  readPtyGeometry = vi.fn(() => ({ cols: this.info.cols, rows: this.info.rows }));
  setSabModeEnabled = vi.fn();
  setActivityMonitorTier = vi.fn();
  startProcessDetector = vi.fn();
  dispose = vi.fn();
  getActivityTier = vi.fn(() => "active" as const);
  getResizeStrategy = vi.fn(() => "default" as const);
  isBracketedPasteMode = vi.fn(() => false);

  constructor(
    id: string,
    options: SpawnOptionsShape,
    callbacks: TerminalCallbacks,
    _deps: unknown,
    spawnContext: { shell?: string; args?: string[] } | undefined,
    ptyProcess: MockPtyProcess
  ) {
    this.id = id;
    this.callbacks = callbacks;
    this.ptyProcess = ptyProcess;
    this.info = {
      id,
      cwd: options.cwd,
      cols: options.cols,
      rows: options.rows,
      kind: options.kind,
      launchAgentId: options.launchAgentId,
      projectId: options.projectId,
      spawnedAt: options.spawnedAt ?? Date.now(),
      isExited: false,
      wasKilled: false,
      semanticBuffer: [],
      restartCount: 0,
      lastInputTime: 0,
      lastOutputTime: 0,
      ptyProcess,
      shell: spawnContext?.shell,
      spawnArgs: spawnContext?.args,
    };
    shared.created.push(this);
  }

  getInfo(): TerminalInfoShape {
    return this.info;
  }

  // Windows reads it to hold the tree-kill helper warm while PTYs are live.
  getPublicState(): { hasPty: boolean } {
    return { hasPty: !this.info.wasKilled && !this.info.isExited };
  }

  isAgentCurrentlyLive(): boolean {
    return !!this.info.detectedAgentId;
  }

  finalScreenOwed = false;
  keepFinalScreenOnExit = vi.fn(() => {
    this.finalScreenOwed = true;
  });

  shouldPreserveOnExit(): boolean {
    return this.finalScreenOwed;
  }

  gracefulShutdown(): Promise<string | null> {
    return Promise.resolve(null);
  }
}

class MockTerminalRegistry {
  add(id: string, terminal: MockTerminalProcess): void {
    shared.terminals.set(id, terminal);
  }

  get(id: string): MockTerminalProcess | undefined {
    return shared.terminals.get(id);
  }

  delete(id: string): void {
    shared.terminals.delete(id);
  }

  has(id: string): boolean {
    return shared.terminals.has(id);
  }

  getAll(): MockTerminalProcess[] {
    return Array.from(shared.terminals.values());
  }

  getAllIds(): string[] {
    return Array.from(shared.terminals.keys());
  }

  entries(): IterableIterator<[string, MockTerminalProcess]> {
    return shared.terminals.entries();
  }

  getForProject(projectId: string): string[] {
    return Array.from(shared.terminals.entries())
      .filter(([, terminal]) => terminal.getInfo().projectId === projectId)
      .map(([id]) => id);
  }

  terminalBelongsToProject(terminal: MockTerminalProcess, projectId: string): boolean {
    return terminal.getInfo().projectId === projectId;
  }

  clearTrashTimeout(_id: string): void {}

  isInTrash(_id: string): boolean {
    return false;
  }

  getTrashExpiresAt(_id: string): number | undefined {
    return undefined;
  }

  dispose(): void {
    shared.terminals.clear();
  }
}

class MockAgentStateService {
  transitionState = shared.agentTransitionState;
  emitAgentKilled = shared.agentEmitKilled;
}

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  execFileSync: shared.execFileSync,
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const patched = { ...actual, readlinkSync: shared.readlinkSync };
  return { ...patched, default: patched };
});

vi.mock("../pty/terminalSpawn.js", () => ({
  computeSpawnContext: shared.computeSpawnContext,
  acquirePtyProcess: shared.acquirePtyProcess,
}));

vi.mock("../pty/index.js", () => ({
  TerminalRegistry: MockTerminalRegistry,
  AgentStateService: MockAgentStateService,
  TerminalProcess: MockTerminalProcess,
  TerminalSnapshot: class {},
}));

vi.mock("../events.js", () => ({
  events: {
    emit: shared.eventsEmit,
  },
}));

vi.mock("../pty/TerminalSerializerService.js", () => ({
  disposeTerminalSerializerService: shared.disposeSerializer,
}));

vi.mock("../pty/terminalSessionPersistence.js", () => ({
  deleteSessionFile: shared.deleteSessionFile,
  flushPendingSessionWritesSync: shared.flushPendingSessionWritesSync,
}));

vi.mock("../pty/agentSessionHistory.js", () => ({
  persistAgentSession: shared.persistAgentSession,
}));

const logDebug = vi.fn();
const logInfo = vi.fn();
const logWarn = vi.fn();
const logError = vi.fn();

vi.mock("../../utils/logger.js", () => ({
  createLogger: vi.fn(() => ({
    debug: logDebug,
    info: logInfo,
    warn: logWarn,
    error: logError,
  })),
  logDebug,
  logInfo,
  logWarn,
  logError,
}));

const { PtyManager } = await import("../PtyManager.js");
const { GRACEFUL_KILL_TERMINAL_BUDGET_MS } = await import("../pty/types.js");

function createPtyProcess(): MockPtyProcess {
  return {
    kill: vi.fn(),
    pid: 123,
    cols: 80,
    rows: 24,
    process: "zsh",
  };
}

function spawnOptions(overrides?: Partial<SpawnOptionsShape>): SpawnOptionsShape {
  return {
    cwd: "/repo",
    cols: 80,
    rows: 24,
    kind: "terminal",
    ...overrides,
  };
}

describe("PtyManager adversarial", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shared.terminals.clear();
    shared.created.length = 0;
    shared.computeSpawnContext.mockReturnValue({
      env: {},
      shell: "/bin/zsh",
      args: ["-l"],
    });
    shared.acquirePtyProcess.mockImplementation(() => createPtyProcess());
    shared.agentTransitionState.mockReturnValue(true);
    shared.deleteSessionFile.mockResolvedValue(undefined);
    shared.persistAgentSession.mockResolvedValue(undefined);
  });

  it("STALE_EXIT_DOES_NOT_DELETE_REPLACEMENT", () => {
    const manager = new PtyManager();

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    // Mark the first terminal killed-but-not-yet-reaped so the same-id respawn
    // is allowed (a LIVE owner is now rejected — see DUPLICATE_LIVE_SPAWN_*).
    shared.created[0]!.info.wasKilled = true;
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));

    const exits: Array<{ id: string; code: number }> = [];
    manager.on("exit", (id: string, code: number) => {
      exits.push({ id, code });
    });

    const oldTerminal = shared.created[0]!;
    const newTerminal = shared.created[1]!;

    oldTerminal.callbacks.onExit("t1", 1);

    expect(manager.hasTerminal("t1")).toBe(true);
    expect(manager.getTerminal("t1")?.spawnedAt).toBe(newTerminal.info.spawnedAt);
    expect(exits).toEqual([]);

    newTerminal.callbacks.onExit("t1", 0);

    expect(exits).toEqual([{ id: "t1", code: 0 }]);
    expect(manager.hasTerminal("t1")).toBe(false);
  });

  it("GRACEFUL_CAPTURE_OPENS_ONLY_FOR_THE_CURRENT_INCARNATION", () => {
    const manager = new PtyManager();
    const lease = { shouldDiscard: vi.fn(() => false), close: vi.fn() };
    const open = vi.fn((_id: string) => lease);

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const oldTerminal = shared.created[0]!;
    // No host registered: teardowns run under ordinary holds.
    expect(oldTerminal.callbacks.openGracefulCapture?.("t1")).toBeNull();

    manager.setGracefulCaptureHost({ open });
    expect(oldTerminal.callbacks.openGracefulCapture?.("t1")).toBe(lease);
    expect(open).toHaveBeenCalledWith("t1");

    oldTerminal.info.wasKilled = true;
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const newTerminal = shared.created[1]!;
    open.mockClear();

    // The replaced incarnation cannot open a window on its successor's id.
    expect(oldTerminal.callbacks.openGracefulCapture?.("t1")).toBeNull();
    expect(open).not.toHaveBeenCalled();

    expect(newTerminal.callbacks.openGracefulCapture?.("t1")).toBe(lease);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("FIRST_PROMPT_REPORTS_ONLY_FOR_THE_CURRENT_INCARNATION (#15521)", () => {
    const manager = new PtyManager();
    const reported: unknown[][] = [];
    manager.on("first-prompt-written", (...args: unknown[]) => reported.push(args));
    const record: TerminalFirstPrompt = { text: "Fix the login bug", via: "send", at: 5 };

    manager.spawn("t1", spawnOptions({ projectId: "project-a", launchGeneration: 1 }));
    const oldTerminal = shared.created[0]!;
    oldTerminal.info.wasKilled = true;
    manager.spawn("t1", spawnOptions({ projectId: "project-a", launchGeneration: 2 }));
    const newTerminal = shared.created[1]!;

    oldTerminal.callbacks.onFirstPromptWritten?.("t1", record);
    newTerminal.callbacks.onFirstPromptWritten?.("t1", record);

    expect(reported).toEqual([["t1", 2, record]]);
  });

  it("INPUT_REPORTS_THE_PROJECT_OF_THE_INCARNATION_THAT_TOOK_IT (#18528)", () => {
    const manager = new PtyManager();
    const reported: unknown[][] = [];
    manager.on("input-written", (...args: unknown[]) => reported.push(args));
    const written = { kind: "keys", at: 5 } as const;

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const oldTerminal = shared.created[0]!;
    oldTerminal.callbacks.onInputWritten?.("t1", written);
    oldTerminal.info.wasKilled = true;
    manager.spawn("t1", spawnOptions({ projectId: "project-b" }));
    oldTerminal.callbacks.onInputWritten?.("t1", written);
    shared.created[1]!.callbacks.onInputWritten?.("t1", written);
    manager.spawn("t2", spawnOptions({ projectId: undefined }));
    shared.created[2]!.callbacks.onInputWritten?.("t2", written);

    expect(reported).toEqual([
      ["t1", "project-a", written],
      ["t1", "project-b", written],
      ["t2", null, written],
    ]);
  });

  it("ACTIVE_PROJECT_FILTER_GATES_DATA_EMISSION", () => {
    const manager = new PtyManager();
    const received: Array<{ id: string; data: string | Uint8Array }> = [];

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    manager.spawn("t2", spawnOptions({ projectId: "project-b" }));
    manager.on("data", (id: string, data: string | Uint8Array) => {
      received.push({ id, data });
    });

    manager.setActiveProject("project-a");
    shared.created[0]!.callbacks.emitData("t1", "hello-a");
    shared.created[1]!.callbacks.emitData("t2", "hello-b");

    expect(received).toEqual([{ id: "t1", data: "hello-a" }]);
  });

  it("DUPLICATE_LIVE_SPAWN_REJECTS_AND_PRESERVES_OWNER", () => {
    const manager = new PtyManager();

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const original = shared.created[0]!;

    let thrown: NodeJS.ErrnoException | undefined;
    try {
      manager.spawn("t1", spawnOptions({ projectId: "project-b" }));
    } catch (error) {
      thrown = error as NodeJS.ErrnoException;
    }

    // A spawn against a LIVE id is rejected — the running terminal is untouched,
    // not silently killed and replaced (#11341).
    expect(thrown?.code).toBe("TERMINAL_ALREADY_LIVE");
    expect(original.kill).not.toHaveBeenCalled();
    expect(shared.created).toHaveLength(1); // no replacement TerminalProcess built
    expect(manager.getActiveTerminalIds()).toEqual(["t1"]);
    expect(manager.getTerminal("t1")?.projectId).toBe("project-a");
  });

  it("SPAWN_REPLACES_EXITED_PRESERVED_OWNER", () => {
    const manager = new PtyManager();

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const original = shared.created[0]!;
    // Terminal exited but is retained for its scrollback snapshot — a same-id
    // spawn is allowed and replaces it, keeping restart/resume working.
    original.info.isExited = true;

    let thrown: unknown;
    try {
      manager.spawn("t1", spawnOptions({ projectId: "project-b" }));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeUndefined();
    // The preserved entry is torn down (kill-and-respawn), not silently
    // overwritten — the old terminal's kill runs and a new process is built.
    expect(original.kill).toHaveBeenCalledTimes(1);
    expect(shared.created).toHaveLength(2);
    expect(manager.getTerminal("t1")?.projectId).toBe("project-b");
  });

  it("SAB_MODE_RETRO_PROPAGATES", () => {
    const manager = new PtyManager();

    manager.spawn("t1", spawnOptions());
    manager.spawn("t2", spawnOptions());

    manager.setSabMode(true);
    manager.setSabMode(false);

    expect(shared.created[0]!.setSabModeEnabled).toHaveBeenNthCalledWith(1, true);
    expect(shared.created[0]!.setSabModeEnabled).toHaveBeenNthCalledWith(2, false);
    expect(shared.created[1]!.setSabModeEnabled).toHaveBeenNthCalledWith(1, true);
    expect(shared.created[1]!.setSabModeEnabled).toHaveBeenNthCalledWith(2, false);
  });

  it("KILL_OF_EXITED_TERMINAL_REMOVES_ENTRY", () => {
    const manager = new PtyManager();

    manager.spawn("t1", spawnOptions());
    shared.created[0]!.info.isExited = true;

    manager.kill("t1");

    expect(manager.hasTerminal("t1")).toBe(false);
    expect(shared.deleteSessionFile).toHaveBeenCalledWith("t1");
  });

  it("GET_TERMINAL_INFO_FORWARDS_SPAWN_AND_AGENT_FIELDS", () => {
    shared.computeSpawnContext.mockReturnValueOnce({
      env: {},
      shell: "/usr/local/bin/claude",
      args: ["--dangerously-skip-permissions", "--model", "claude-opus-4-7"],
    });

    const manager = new PtyManager();

    manager.spawn(
      "agent-1",
      spawnOptions({ kind: "terminal", launchAgentId: "claude", projectId: "project-a" })
    );

    const created = shared.created[0]!;
    created.info.agentLaunchFlags = ["--dangerously-skip-permissions"];
    created.info.agentModelId = "claude-opus-4-7";
    created.info.detectedAgentId = "claude";

    const payload = manager.getTerminalInfo("agent-1");

    expect(payload).not.toBeNull();
    expect(payload!.shell).toBe("/usr/local/bin/claude");
    expect(payload!.spawnArgs).toEqual([
      "--dangerously-skip-permissions",
      "--model",
      "claude-opus-4-7",
    ]);
    expect(payload!.agentLaunchFlags).toEqual(["--dangerously-skip-permissions"]);
    expect(payload!.agentModelId).toBe("claude-opus-4-7");
    expect(payload!.detectedAgentId).toBe("claude");
  });

  it("GET_TERMINAL_INFO_REPORTS_BRACKETED_PASTE_ONLY_WHILE_THE_PTY_LIVES", () => {
    const manager = new PtyManager();
    manager.spawn("agent-1", spawnOptions({ kind: "terminal", launchAgentId: "claude" }));
    const created = shared.created[0]!;
    created.isBracketedPasteMode.mockReturnValue(true);

    expect(manager.getTerminalInfo("agent-1")!.bracketedPasteMode).toBe(true);

    created.isBracketedPasteMode.mockReturnValue(false);
    expect(manager.getTerminalInfo("agent-1")!.bracketedPasteMode).toBe(false);

    created.isBracketedPasteMode.mockReturnValue(true);
    created.info.isExited = true;
    expect(manager.getTerminalInfo("agent-1")!.bracketedPasteMode).toBe(false);
  });

  describe("GET_TERMINAL_INFO_TTY", () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const setPlatform = (value: NodeJS.Platform) =>
      Object.defineProperty(process, "platform", { ...realPlatform, value });

    afterEach(() => {
      Object.defineProperty(process, "platform", realPlatform);
    });

    function spawnWithTty(ptsName: string | undefined) {
      shared.acquirePtyProcess.mockImplementation(() => ({
        ptyProcess: { ...createPtyProcess(), ptsName },
      }));
      const manager = new PtyManager();
      manager.spawn("t1", spawnOptions({ kind: "terminal" }));
      return { manager, created: shared.created[0]! };
    }

    it.each([
      ["darwin", "/dev/ttys003"],
      ["linux", "/dev/pts/7"],
    ] as const)("REPORTS_THE_SPAWN_TIME_DEVICE_PATH_ON_%s", (platform, ptsName) => {
      setPlatform(platform);
      const { manager } = spawnWithTty(ptsName);

      expect(manager.getTerminalInfo("t1")!.ptyTty).toBe(ptsName);
    });

    it.each(["darwin", "linux"] as const)(
      "NEVER_PROBES_PS_OR_PROC_ACROSS_REPEATED_QUERIES_ON_%s",
      (platform) => {
        setPlatform(platform);
        const { manager } = spawnWithTty("/dev/ttys003");

        for (let i = 0; i < 50; i++) {
          expect(manager.getTerminalInfo("t1")!.ptyTty).toBe("/dev/ttys003");
        }

        expect(shared.execFileSync).not.toHaveBeenCalled();
        expect(shared.readlinkSync).not.toHaveBeenCalled();
      }
    );

    it("OMITS_THE_PATH_ONCE_THE_PTY_HAS_EXITED_OR_BEEN_KILLED", () => {
      setPlatform("linux");
      const { manager, created } = spawnWithTty("/dev/pts/7");

      created.info.isExited = true;
      expect(manager.getTerminalInfo("t1")!.ptyTty).toBeUndefined();

      created.info.isExited = false;
      created.info.wasKilled = true;
      expect(manager.getTerminalInfo("t1")!.ptyTty).toBeUndefined();
    });

    it("OMITS_THE_PATH_ON_WINDOWS", () => {
      // Spawning under win32 would start the real tree-kill helper (powershell.exe).
      const { manager } = spawnWithTty("/dev/ttys003");
      setPlatform("win32");

      expect(manager.getTerminalInfo("t1")!.ptyTty).toBeUndefined();
    });

    it.each([undefined, "", 7, null])("OMITS_THE_PATH_WHEN_THE_PTY_REPORTS_%j", (ptsName) => {
      setPlatform("darwin");
      const { manager } = spawnWithTty(ptsName as string | undefined);

      expect(manager.getTerminalInfo("t1")!.ptyTty).toBeUndefined();
    });

    it("REPORTS_THE_SUCCESSOR_PATH_AFTER_A_SAME_ID_RESPAWN", () => {
      setPlatform("linux");
      const { manager, created } = spawnWithTty("/dev/pts/7");
      expect(manager.getTerminalInfo("t1")!.ptyTty).toBe("/dev/pts/7");
      created.info.wasKilled = true;
      shared.acquirePtyProcess.mockImplementation(() => ({
        ptyProcess: { ...createPtyProcess(), ptsName: "/dev/pts/9" },
      }));

      manager.spawn("t1", spawnOptions({ kind: "terminal" }));

      expect(manager.getTerminalInfo("t1")!.ptyTty).toBe("/dev/pts/9");
    });
  });

  it("DISPOSE_EMITS_AGENT_KILLED_ONLY_FOR_AGENTS", () => {
    const manager = new PtyManager();
    const listener = vi.fn();
    manager.on("data", listener);

    manager.spawn(
      "agent-1",
      spawnOptions({ kind: "terminal", launchAgentId: "claude", projectId: "project-a" })
    );
    manager.spawn("term-1", spawnOptions({ projectId: "project-a" }));

    manager.dispose();

    expect(shared.agentEmitKilled).toHaveBeenCalledTimes(1);
    expect(shared.agentEmitKilled).toHaveBeenCalledWith(
      expect.objectContaining({ id: "agent-1", launchAgentId: "claude" }),
      "cleanup"
    );
    expect(shared.created[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(shared.created[1]!.dispose).toHaveBeenCalledTimes(1);
    expect(manager.listenerCount("data")).toBe(0);
    expect(shared.disposeSerializer).toHaveBeenCalledTimes(1);
  });

  it("DISPOSE_LANDS_PENDING_SESSION_WRITES_AFTER_EVERY_TERMINAL", () => {
    const manager = new PtyManager();
    manager.spawn("term-1", spawnOptions({ projectId: "project-a" }));
    manager.spawn("term-2", spawnOptions({ projectId: "project-a" }));
    const order: string[] = [];
    shared.created[0]!.dispose.mockImplementation(() => order.push("term-1"));
    shared.created[1]!.dispose.mockImplementation(() => order.push("term-2"));
    shared.flushPendingSessionWritesSync.mockImplementationOnce(() => order.push("flush"));

    manager.dispose();

    expect(order).toEqual(["term-1", "term-2", "flush"]);
  });

  it("DISPOSE_LANDS_PENDING_SESSION_WRITES_WITH_NO_TERMINALS_LEFT", () => {
    // A terminal that exited and was killed is gone from the registry, but its
    // capture's write can still be in flight.
    new PtyManager().dispose();

    expect(shared.flushPendingSessionWritesSync).toHaveBeenCalledTimes(1);
  });

  it("DISPOSE_LANDS_PENDING_SESSION_WRITES_AFTER_TERMINALS_EVEN_WHEN_ONE_THROWS", () => {
    const manager = new PtyManager();
    manager.spawn("term-1", spawnOptions({ projectId: "project-a" }));
    manager.spawn("term-2", spawnOptions({ projectId: "project-a" }));
    const order: string[] = [];
    shared.created[0]!.dispose.mockImplementation(() => {
      order.push("term-1");
      throw new Error("dispose boom");
    });
    shared.flushPendingSessionWritesSync.mockImplementationOnce(() => order.push("flush"));

    expect(() => manager.dispose()).toThrow("dispose boom");

    // A terminal's own dispose flush runs first and supersedes what it covers;
    // the drain still runs when a dispose throws, since pty-host exits next.
    expect(order).toEqual(["term-1", "flush"]);
    expect(shared.flushPendingSessionWritesSync).toHaveBeenCalledTimes(1);
  });

  it("RESIZE_BEFORE_SPAWN_APPLIES_BUFFERED_DIMS", () => {
    const manager = new PtyManager();

    manager.resize("t1", 120, 40);
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));

    const created = shared.created[0]!;
    expect(created.info.cols).toBe(120);
    expect(created.info.rows).toBe(40);
    expect(created.resize).not.toHaveBeenCalled();
  });

  it("RESIZE_BEFORE_SPAWN_COALESCES_LAST_WRITE", () => {
    const manager = new PtyManager();

    manager.resize("t1", 80, 24);
    manager.resize("t1", 140, 50);
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));

    const created = shared.created[0]!;
    expect(created.info.cols).toBe(140);
    expect(created.info.rows).toBe(50);
  });

  it("RESIZE_AFTER_SPAWN_FORWARDS_TO_TERMINAL", () => {
    const manager = new PtyManager();

    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    manager.resize("t1", 90, 32);

    const created = shared.created[0]!;
    expect(created.resize).toHaveBeenCalledWith(90, 32);
  });

  it("KILL_CLEARS_PENDING_RESIZE", () => {
    const manager = new PtyManager();

    manager.resize("t1", 200, 60);
    manager.kill("t1");
    manager.spawn("t1", spawnOptions({ projectId: "project-a", cols: 80, rows: 24 }));

    const created = shared.created[0]!;
    // Pending dims were cleared by kill, so spawn uses its own options.
    expect(created.info.cols).toBe(80);
    expect(created.info.rows).toBe(24);
  });

  it("SPAWN_CONSUMES_PENDING_RESIZE_ONCE", () => {
    const manager = new PtyManager();

    manager.resize("t1", 200, 60);
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));

    expect(shared.created[0]!.info.cols).toBe(200);
    expect(shared.created[0]!.info.rows).toBe(60);

    // Kill and respawn — no pending entry should remain to leak into the next boot.
    manager.kill("t1");
    manager.spawn("t1", spawnOptions({ projectId: "project-a", cols: 80, rows: 24 }));

    expect(shared.created[1]!.info.cols).toBe(80);
    expect(shared.created[1]!.info.rows).toBe(24);
  });

  it("SPAWN_FAILURE_PRESERVES_PENDING_RESIZE_FOR_RETRY", () => {
    const manager = new PtyManager();

    manager.resize("t1", 200, 60);

    // Force the first spawn attempt to throw before registry.add fires.
    shared.acquirePtyProcess.mockImplementationOnce(() => {
      throw new Error("simulated pty.spawn failure");
    });

    expect(() => manager.spawn("t1", spawnOptions({ projectId: "project-a" }))).toThrow(
      "simulated pty.spawn"
    );
    expect(shared.created).toHaveLength(0);

    // Retry should still pick up the buffered dims because the failed spawn
    // never reached registry.add and so never consumed the pending entry.
    manager.spawn("t1", spawnOptions({ projectId: "project-a", cols: 80, rows: 24 }));
    expect(shared.created[0]!.info.cols).toBe(200);
    expect(shared.created[0]!.info.rows).toBe(60);
  });

  it("GRACEFUL_KILL_CLEARS_PENDING_RESIZE", async () => {
    const manager = new PtyManager();

    manager.resize("t1", 200, 60);
    // No spawn yet — gracefulKill should clear the pending entry.
    await manager.gracefulKill("t1");

    manager.spawn("t1", spawnOptions({ projectId: "project-a", cols: 80, rows: 24 }));
    expect(shared.created[0]!.info.cols).toBe(80);
    expect(shared.created[0]!.info.rows).toBe(24);
  });

  it("RESIZE_REJECTS_INVALID_DIMS", () => {
    const manager = new PtyManager();

    manager.resize("t1", 0, 24);
    manager.resize("t1", 80, NaN);
    manager.resize("t1", -10, 24);

    manager.spawn("t1", spawnOptions({ projectId: "project-a", cols: 80, rows: 24 }));

    // None of the invalid resizes should have been buffered.
    expect(shared.created[0]!.info.cols).toBe(80);
    expect(shared.created[0]!.info.rows).toBe(24);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("invalid dims"));
  });
});

describe("PtyManager gracefulKillByProject partial capture (#12180)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shared.terminals.clear();
    shared.created.length = 0;
    shared.computeSpawnContext.mockReturnValue({ env: {}, shell: "/bin/zsh", args: ["-l"] });
    shared.acquirePtyProcess.mockImplementation(() => createPtyProcess());
    shared.agentTransitionState.mockReturnValue(true);
    shared.deleteSessionFile.mockResolvedValue(undefined);
    shared.persistAgentSession.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Two panes in one project: the first captures at once, the second hangs. */
  function spawnFastAndHung(manager: InstanceType<typeof PtyManager>): void {
    manager.spawn("fast", spawnOptions({ projectId: "project-a" }));
    manager.spawn("hung", spawnOptions({ projectId: "project-a" }));
    shared.created[0]!.gracefulShutdown = () => Promise.resolve("sess-fast");
    shared.created[1]!.gracefulShutdown = () => new Promise<string | null>(() => {});
  }

  it("keeps a fast pane's capture when a sibling outruns the per-terminal budget", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    spawnFastAndHung(manager);

    const promise = manager.gracefulKillByProject("project-a");
    await vi.advanceTimersByTimeAsync(GRACEFUL_KILL_TERMINAL_BUDGET_MS);

    // The whole point of #12180: the hung pane costs its own id and nothing
    // more. Before the per-terminal budget, `Promise.all` held "sess-fast"
    // until the caller gave up and discarded the project wholesale.
    await expect(promise).resolves.toEqual([
      { id: "fast", agentSessionId: "sess-fast" },
      { id: "hung", agentSessionId: null },
    ]);
  });

  it("does not resolve a hung pane before its budget elapses", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    spawnFastAndHung(manager);

    let settled = false;
    void manager.gracefulKillByProject("project-a").then(() => {
      settled = true;
    });

    // One tick short: the budget must not be truncating captures early.
    await vi.advanceTimersByTimeAsync(GRACEFUL_KILL_TERMINAL_BUDGET_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });

  it("reports the fast pane through onTerminalSettled before the batch resolves", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    spawnFastAndHung(manager);

    const reported: Array<{ id: string; agentSessionId: string | null }> = [];
    const promise = manager.gracefulKillByProject("project-a", undefined, (result) => {
      reported.push(result);
    });

    // Nothing advanced yet, so the batch is still waiting on the hung pane —
    // this is exactly the window in which the quit chain's deadline fires, and
    // the capture has to already be out.
    await vi.advanceTimersByTimeAsync(0);
    expect(reported).toEqual([{ id: "fast", agentSessionId: "sess-fast" }]);

    await vi.advanceTimersByTimeAsync(GRACEFUL_KILL_TERMINAL_BUDGET_MS);
    await promise;
    expect(reported).toEqual([
      { id: "fast", agentSessionId: "sess-fast" },
      { id: "hung", agentSessionId: null },
    ]);
  });

  it("kills a pane that outran its budget before the batch resolves", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    spawnFastAndHung(manager);

    const promise = manager.gracefulKillByProject("project-a");
    await vi.advanceTimersByTimeAsync(GRACEFUL_KILL_TERMINAL_BUDGET_MS);
    await promise;

    // Callers read the resolved batch as an acknowledged teardown and delete a
    // project's restoration state on it (#11340), so the kill cannot be left to
    // the abandoned chain to issue after we have already answered.
    expect(shared.created[1]!.kill).toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("outran its budget"));
  });

  it("keeps the capture when the progress reporter throws", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    manager.spawn("fast", spawnOptions({ projectId: "project-a" }));
    shared.created[0]!.gracefulShutdown = () => Promise.resolve("sess-fast");

    const promise = manager.gracefulKillByProject("project-a", undefined, () => {
      throw new Error("transport gone");
    });
    await vi.advanceTimersByTimeAsync(0);

    await expect(promise).resolves.toEqual([{ id: "fast", agentSessionId: "sess-fast" }]);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("progress report failed"),
      expect.any(Error)
    );
  });

  it("isolates a rejecting pane from its siblings and still falls back to kill", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    manager.spawn("ok", spawnOptions({ projectId: "project-a" }));
    manager.spawn("bad", spawnOptions({ projectId: "project-a" }));
    shared.created[0]!.gracefulShutdown = () => Promise.resolve("sess-ok");
    shared.created[1]!.gracefulShutdown = () => Promise.reject(new Error("pty gone"));

    const promise = manager.gracefulKillByProject("project-a");
    await vi.advanceTimersByTimeAsync(0);

    await expect(promise).resolves.toEqual([
      { id: "ok", agentSessionId: "sess-ok" },
      { id: "bad", agentSessionId: null },
    ]);
    expect(shared.created[1]!.kill).toHaveBeenCalled();
  });
});

// Session-preserving teardowns signal-kill plain shells, which node-pty reports
// as code 0. Their exits carry a mark so the renderer keeps the pane in the
// layout it restores on reopen instead of auto-trashing it (#13841).
describe("PtyManager final screen for skipped views (#18365)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shared.terminals.clear();
    shared.created.length = 0;
    shared.computeSpawnContext.mockReturnValue({ env: {}, shell: "/bin/zsh", args: ["-l"] });
    shared.acquirePtyProcess.mockImplementation(() => createPtyProcess());
  });

  it("keeps an exiting terminal whose views still owe a repaint, and asks before the exit event", () => {
    const manager = new PtyManager();
    const owed = new Set(["shell"]);
    manager.setFinalScreenKeeper((id) => owed.has(id));
    manager.spawn("shell", spawnOptions({ projectId: "project-a" }));
    manager.spawn("other", spawnOptions({ projectId: "project-a" }));
    const [shell, other] = shared.created;
    const exits: Array<{ id: string; preserved: boolean | undefined }> = [];
    manager.on(
      "exit",
      (
        id: string,
        _code: number,
        _signal?: number,
        _gen?: number,
        _session?: boolean,
        _spawnedAt?: number,
        preserved?: boolean
      ) => {
        // The host's exit listener clears what was skipped.
        owed.delete(id);
        exits.push({ id, preserved });
      }
    );

    shell!.callbacks.onExit("shell", 1);
    other!.callbacks.onExit("other", 1);

    expect(shell!.keepFinalScreenOnExit).toHaveBeenCalledTimes(1);
    expect(other!.keepFinalScreenOnExit).not.toHaveBeenCalled();
    expect(exits).toEqual([
      { id: "shell", preserved: true },
      { id: "other", preserved: false },
    ]);
    expect(manager.getTerminal("shell")).toBeDefined();
    expect(manager.getTerminal("other")).toBeUndefined();
  });
});

describe("PtyManager session-preserving teardown exits (#13841)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shared.terminals.clear();
    shared.created.length = 0;
    shared.computeSpawnContext.mockReturnValue({ env: {}, shell: "/bin/zsh", args: ["-l"] });
    shared.acquirePtyProcess.mockImplementation(() => createPtyProcess());
    shared.agentTransitionState.mockReturnValue(true);
    shared.deleteSessionFile.mockResolvedValue(undefined);
    shared.persistAgentSession.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function recordExits(manager: InstanceType<typeof PtyManager>) {
    const exits: Array<{ id: string; preserveSession: boolean | undefined }> = [];
    manager.on(
      "exit",
      (id: string, _code: number, _signal?: number, _gen?: number, preserveSession?: boolean) => {
        exits.push({ id, preserveSession });
      }
    );
    return exits;
  }

  it("marks the exit of every terminal the teardown kills", async () => {
    const manager = new PtyManager();
    manager.spawn("shell", spawnOptions({ projectId: "project-a" }));
    manager.spawn("agent", spawnOptions({ projectId: "project-a", kind: "agent" }));
    const [shell, agent] = shared.created;
    agent!.gracefulShutdown = () => Promise.resolve("sess-agent");
    const exits = recordExits(manager);

    await manager.gracefulKillByProject("project-a", { preserveSession: true });
    shell!.callbacks.onExit("shell", 0);
    agent!.callbacks.onExit("agent", 0);

    expect(exits).toEqual([
      { id: "shell", preserveSession: true },
      { id: "agent", preserveSession: true },
    ]);
  });

  it("marks an agent that exits on its own partway through its quit sequence", async () => {
    const manager = new PtyManager();
    manager.spawn("agent", spawnOptions({ projectId: "project-a", kind: "agent" }));
    const agent = shared.created[0]!;
    let finishShutdown: (id: string | null) => void = () => {};
    agent.gracefulShutdown = () =>
      new Promise<string | null>((resolve) => {
        finishShutdown = resolve;
      });
    const exits = recordExits(manager);

    const teardown = manager.gracefulKillByProject("project-a", { preserveSession: true });
    agent.callbacks.onExit("agent", 0);
    finishShutdown(null);
    await teardown;

    expect(exits).toEqual([{ id: "agent", preserveSession: true }]);
  });

  it("marks a terminal killed for outrunning its budget", async () => {
    vi.useFakeTimers();
    const manager = new PtyManager();
    manager.spawn("hung", spawnOptions({ projectId: "project-a", kind: "agent" }));
    const hung = shared.created[0]!;
    hung.gracefulShutdown = () => new Promise<string | null>(() => {});
    const exits = recordExits(manager);

    const teardown = manager.gracefulKillByProject("project-a", { preserveSession: true });
    await vi.advanceTimersByTimeAsync(GRACEFUL_KILL_TERMINAL_BUDGET_MS);
    await teardown;
    expect(hung.kill).toHaveBeenCalledWith("graceful-kill-timeout", undefined, expect.anything());
    hung.callbacks.onExit("hung", 0);

    expect(exits).toEqual([{ id: "hung", preserveSession: true }]);
  });

  it("leaves exits unmarked for a teardown that deletes the session, a single kill, or a natural exit", async () => {
    const manager = new PtyManager();
    manager.spawn("closed", spawnOptions({ projectId: "project-a" }));
    manager.spawn("killed", spawnOptions({ projectId: "project-b" }));
    manager.spawn("natural", spawnOptions({ projectId: "project-c" }));
    const [closed, killed, natural] = shared.created;
    const exits = recordExits(manager);

    await manager.gracefulKillByProject("project-a");
    closed!.callbacks.onExit("closed", 0);
    manager.kill("killed", "user", { preserveSession: true });
    killed!.callbacks.onExit("killed", 0);
    natural!.callbacks.onExit("natural", 0);

    expect(exits).toEqual([
      { id: "closed", preserveSession: undefined },
      { id: "killed", preserveSession: undefined },
      { id: "natural", preserveSession: undefined },
    ]);
  });

  it("does not mark a same-id respawn that lands while the teardown is still running", async () => {
    const manager = new PtyManager();
    manager.spawn("shell", spawnOptions({ projectId: "project-a" }));
    manager.spawn("agent", spawnOptions({ projectId: "project-a", kind: "agent" }));
    let finishAgent: (id: string | null) => void = () => {};
    shared.created[1]!.gracefulShutdown = () =>
      new Promise<string | null>((resolve) => {
        finishAgent = resolve;
      });
    const exits = recordExits(manager);

    const teardown = manager.gracefulKillByProject("project-a", { preserveSession: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(shared.created[0]!.kill).toHaveBeenCalled();
    manager.spawn("shell", spawnOptions({ projectId: "project-a" }));
    shared.created[2]!.callbacks.onExit("shell", 0);
    finishAgent(null);
    await teardown;

    expect(exits).toEqual([{ id: "shell", preserveSession: undefined }]);
  });

  it("does not carry the mark onto a same-id respawn", async () => {
    const manager = new PtyManager();
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const exits = recordExits(manager);

    await manager.gracefulKillByProject("project-a", { preserveSession: true });
    manager.spawn("t1", spawnOptions({ projectId: "project-a" }));
    const [old, successor] = shared.created;

    old!.callbacks.onExit("t1", 0);
    successor!.callbacks.onExit("t1", 0);

    expect(exits).toEqual([{ id: "t1", preserveSession: undefined }]);
  });
});
