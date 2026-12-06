import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { SharedRingBuffer } from "../../shared/utils/SharedRingBuffer.js";
import { HIDDEN_VIEW_SKIP_REASON } from "../../shared/types/pty-host.js";
import { IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES } from "../services/pty/types.js";

type TestMock = Mock;

class MiniEmitter {
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): this {
    const current = this.listeners.get(event) ?? [];
    current.push(listener);
    this.listeners.set(event, current);
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const current = this.listeners.get(event);
    if (!current) return false;
    for (const listener of [...current]) {
      listener(...args);
    }
    return current.length > 0;
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): this {
    const current = this.listeners.get(event);
    if (!current) return this;
    this.listeners.set(
      event,
      current.filter((candidate) => candidate !== listener)
    );
    return this;
  }

  removeAllListeners(event?: string): this {
    if (event) {
      this.listeners.delete(event);
    } else {
      this.listeners.clear();
    }
    return this;
  }
}

interface MockParentPort extends MiniEmitter {
  postMessage: TestMock;
}

interface MockRendererPort extends MiniEmitter {
  postMessage: TestMock;
  start: TestMock;
  close: TestMock;
}

interface MockTerminalRecord {
  id: string;
  projectId?: string;
  cwd: string;
  spawnedAt: number;
  ptyProcess: {
    pause: TestMock;
    resume: TestMock;
    pid: number;
  };
  analysisEnabled?: boolean;
  wasKilled?: boolean;
  isExited?: boolean;
  lastInputTime?: number;
  launchAgentId?: string;
}

interface InspectablePauseCoordinator {
  pause: TestMock;
  resume: TestMock;
  forceReleaseAll: TestMock;
  enterCaptureMode: TestMock;
  exitCaptureMode: TestMock;
  heldTokens: Set<string>;
  readonly isPaused: boolean;
  readonly isCapturing: boolean;
}

type PendingSegment = { data: Uint8Array; offset: number };

interface InspectableBackpressureManager {
  stats: {
    pauseCount: number;
    resumeCount: number;
    suspendCount: number;
    forceResumeCount: number;
  };
  pauseStartTimes: Map<string, number>;
  pausedIntervals: Map<string, ReturnType<typeof setTimeout>>;
  suspended: Set<string>;
  pendingSegments: Map<string, PendingSegment[]>;
  emitTerminalStatus: (
    id: string,
    status: string,
    bufferUtilization?: number,
    pauseDuration?: number
  ) => void;
  emitReliabilityMetric: TestMock;
  getPauseStartTime: (id: string) => number | undefined;
  setPauseStartTime: (id: string, time: number) => void;
  deletePauseStartTime: (id: string) => void;
  getPausedInterval: (id: string) => ReturnType<typeof setTimeout> | undefined;
  setPausedInterval: (id: string, timer: ReturnType<typeof setTimeout>) => void;
  deletePausedInterval: (id: string) => void;
  isPaused: (id: string) => boolean;
  isSuspended: (id: string) => boolean;
  setSuspended: (id: string) => void;
  clearSuspended: (id: string) => void;
  getActivityTier: (id: string) => "active" | "background";
  setActivityTier: (id: string, tier: "active" | "background") => void;
  enqueuePendingSegment: (id: string, segment: PendingSegment) => boolean;
  hasPendingSegments: (id: string) => boolean;
  getPendingSegments: (id: string) => PendingSegment[] | undefined;
  consumePendingBytes: (id: string, bytes: number) => void;
  clearPendingVisual: (id: string) => void;
  suspendVisualStream: (
    id: string,
    reason: string,
    utilization?: number,
    pauseDuration?: number
  ) => void;
  cleanupTerminal: (id: string) => void;
  dispose: () => void;
}

interface InspectableIpcQueueManager {
  queuedBytes: Map<string, number>;
  deps: { emitReliabilityMetric?: (payload: Record<string, unknown>) => void } | undefined;
  clearQueue: TestMock;
  removeBytes: TestMock;
  tryResume: TestMock;
  isAtCapacity: TestMock;
  addBytes: TestMock;
  getUtilization: TestMock;
  applyBackpressure: TestMock;
  getQueuedBytes: TestMock;
  hiddenQueuedBytes: Map<string, number>;
  addHiddenBytes: TestMock;
  getHiddenQueuedBytes: TestMock;
  isPaused: TestMock;
  noteHiddenSkip: TestMock;
  isSkippingHidden: TestMock;
  clearHiddenSkip: TestMock;
  hasSkippedHidden: TestMock;
  forgetRepaint: TestMock;
  dispose: TestMock;
}

interface InspectablePortQueueManager {
  pauseToken: string;
  pausedIds: Set<string>;
  removeBytes: TestMock;
  tryResume: TestMock;
  clearQueue: TestMock;
  resumeAll: TestMock;
  dispose: TestMock;
  events: string[];
  markPaused: (id: string) => void;
}

interface InspectablePortBatcher {
  dispose: TestMock;
  flushTerminal: TestMock;
  write: TestMock;
  pendingSnapshot: Array<{ id: string; bytes: number; answered?: number[] }>;
  getPendingByteSnapshot: TestMock;
}

const hostState = vi.hoisted(() => ({
  currentParentPort: null as MockParentPort | null,
  terminals: new Map<string, MockTerminalRecord>(),
  currentPtyManager: null as MiniEmitter | null,
  coordinators: [] as InspectablePauseCoordinator[],
  backpressureManagers: [] as InspectableBackpressureManager[],
  ipcQueueManagers: [] as InspectableIpcQueueManager[],
  portQueueManagers: [] as InspectablePortQueueManager[],
  batchers: [] as InspectablePortBatcher[],
  resourceGovernorDeps: null as {
    getDropSnapshot: () => { droppedBytesDelta: number; dataLossCountDelta: number };
    getPausedDurationsSnapshot: () => Array<{ terminalId: string; heldDurationMs: number }>;
  } | null,
  reset() {
    this.currentParentPort = null;
    this.terminals.clear();
    this.currentPtyManager = null;
    this.resourceGovernorDeps = null;
    this.coordinators.length = 0;
    this.backpressureManagers.length = 0;
    this.ipcQueueManagers.length = 0;
    this.portQueueManagers.length = 0;
    this.batchers.length = 0;
  },
}));

function createTerminal(id: string, projectId?: string): MockTerminalRecord {
  return {
    id,
    projectId,
    cwd: "/tmp",
    spawnedAt: Date.now(),
    ptyProcess: {
      pause: vi.fn(),
      resume: vi.fn(),
      pid: 100,
    },
    analysisEnabled: false,
    wasKilled: false,
    isExited: false,
  };
}

/** An agent's cached views keep their budgeted copies (#18365). */
function createAgentTerminal(id: string, projectId?: string): MockTerminalRecord {
  return { ...createTerminal(id, projectId), launchAgentId: "claude" };
}

function createParentPort(): MockParentPort {
  return Object.assign(new MiniEmitter(), {
    postMessage: vi.fn(),
  });
}

function createRendererPort(): MockRendererPort {
  return Object.assign(new MiniEmitter(), {
    postMessage: vi.fn(),
    start: vi.fn(),
    close: vi.fn(),
  });
}

vi.mock("../services/PtyManager.js", () => {
  class MockPtyManager extends MiniEmitter {
    private sabMode = false;
    acknowledgeData = vi.fn();
    setSabMode = vi.fn((enabled: boolean) => {
      this.sabMode = enabled;
    });
    isSabMode = vi.fn(() => this.sabMode);
    setProcessTreeCache = vi.fn();
    setLineageLedger = vi.fn();
    setImagePathProbe = vi.fn();
    setPtyPool = vi.fn();
    setAnalysisWorkerPool = vi.fn();
    setGracefulCaptureHost = vi.fn();
    setFinalScreenKeeper = vi.fn();
    grantReplies = vi.fn();
    withdrawReplies = vi.fn();
    settleReplies = vi.fn();
    settleReplyOwner = vi.fn();
    returnReplyOwner = vi.fn();
    mayDriveFrom = vi.fn(() => true);
    mayDriveLocally = vi.fn(() => true);
    setActivityMonitorTier = vi.fn();
    spawn = vi.fn((id: string, options: { projectId?: string }) => {
      if (!hostState.terminals.has(id)) {
        hostState.terminals.set(id, createTerminal(id, options.projectId));
      }
    });
    getTerminal = vi.fn((id: string) => hostState.terminals.get(id));
    getAll = vi.fn(() => Array.from(hostState.terminals.values()));
    getActivitySignal = vi.fn(() => {
      let latestActivityAt = 0;
      for (const terminal of hostState.terminals.values()) {
        latestActivityAt = Math.max(latestActivityAt, terminal.spawnedAt);
      }
      return { latestActivityAt, terminalCount: hostState.terminals.size };
    });
    write = vi.fn();
    markLaunchInputDone = vi.fn();
    resize = vi.fn();
    kill = vi.fn();
    submit = vi.fn();
    setAnalysisEnabled = vi.fn();
    trimScrollback = vi.fn();
    getAllTerminalSnapshots = vi.fn(() => []);
    transitionState = vi.fn(() => false);
    getTerminalsForProject = vi.fn((projectId: string) =>
      Array.from(hostState.terminals.values())
        .filter((t) => t.projectId === projectId)
        .map((t) => t.id)
    );
    getProjectStats = vi.fn(() => ({ terminalCount: 0, processIds: [], terminalTypes: {} }));
    getAvailableTerminals = vi.fn(() => []);
    getTerminalInfo = vi.fn(() => null);
    replayHistory = vi.fn(() => 0);
    getSerializedStateAsync = vi.fn(async () => null);
    dispose = vi.fn();
    markChecked = vi.fn();
    flushAgentSnapshot = vi.fn();
    restore = vi.fn();
    trash = vi.fn();
    gracefulKill = vi.fn();
    gracefulKillByProject = vi.fn();
    killByProject = vi.fn();
    setResourceMonitoring = vi.fn();
    setResourceProfile = vi.fn();
    setActivityTier = vi.fn();

    constructor() {
      super();
      hostState.currentPtyManager = this;
    }
  }

  return { PtyManager: MockPtyManager };
});

vi.mock("../services/PtyPool.js", () => ({
  PtyPool: class {},
  shouldEnablePtyPool: vi.fn(
    (platform: NodeJS.Platform = process.platform) => platform !== "win32"
  ),
  getPtyPool: vi.fn(() => ({
    warmPool: vi.fn(async () => undefined),
    drainAndRefill: vi.fn(async () => undefined),
    dispose: vi.fn(),
  })),
}));

vi.mock("../services/ProcessTreeCache.js", () => ({
  ProcessTreeCache: class {
    start = vi.fn();
    stop = vi.fn();
    setPollInterval = vi.fn();
    attachLineageLedger = vi.fn();
  },
}));

// The Windows exit batch's verdict, when a test needs one the real batch
// (empty here: PtyManager is mocked) cannot give.
const exitBatch = vi.hoisted(() => ({
  outcome: null as null | {
    unfinished: Array<{ pid: number; startTime: number }>;
    abandoned: number;
  },
}));

vi.mock("../services/pty/ProcessTreeKiller.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/pty/ProcessTreeKiller.js")>();
  return {
    ...actual,
    flushWindowsExitBatchAsync: async () =>
      exitBatch.outcome ?? (await actual.flushWindowsExitBatchAsync()),
  };
});

vi.mock("../services/TerminalLineageLedger.js", () => ({
  TerminalLineageLedger: class {
    hasRoots = vi.fn(() => false);
    reconcile = vi.fn();
    registerRoot = vi.fn();
    markRootClosing = vi.fn();
    getVerifiedOrphanPids = vi.fn(() => []);
    setRootIdentityListener = vi.fn();
    dispose = vi.fn();
  },
  lineageFilePath: vi.fn(() => "/tmp/pty-lineage.json"),
  beginTeardownProbeWindow: vi.fn(),
}));

const prewarmWindowsShell = vi.hoisted(() =>
  vi.fn(async (): Promise<string> => "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
);
vi.mock("../services/pty/terminalShell.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/pty/terminalShell.js")>()),
  prewarmWindowsShell,
}));

vi.mock("../services/pty/TerminalResourceMonitor.js", () => ({
  TerminalResourceMonitor: class {
    dispose = vi.fn();
  },
}));

vi.mock("../pty-host/index.js", async () => {
  const actual =
    await vi.importActual<typeof import("../pty-host/index.js")>("../pty-host/index.js");

  class MockPtyPauseCoordinator implements InspectablePauseCoordinator {
    heldTokens = new Set<string>();

    constructor(private readonly raw: { pause: () => void; resume: () => void }) {
      hostState.coordinators.push(this);
    }

    pause = vi.fn((token: string) => {
      const wasEmpty = this.heldTokens.size === 0;
      this.heldTokens.add(token);
      if (wasEmpty) {
        this.raw.pause();
      }
    });

    resume = vi.fn((token: string) => {
      if (!this.heldTokens.delete(token)) return;
      if (this.heldTokens.size === 0) {
        this.raw.resume();
      }
    });

    forceReleaseAll = vi.fn(() => {
      if (this.heldTokens.size === 0) return;
      this.heldTokens.clear();
      this.raw.resume();
    });

    capturing = false;
    enterCaptureMode = vi.fn(() => {
      this.capturing = true;
    });
    exitCaptureMode = vi.fn(() => {
      this.capturing = false;
      return [];
    });

    get isCapturing(): boolean {
      return this.capturing;
    }

    get isReadPaused(): boolean {
      return this.heldTokens.size > 0 && !this.capturing;
    }

    hasToken(token: string): boolean {
      return this.heldTokens.has(token);
    }

    get isPaused(): boolean {
      return this.heldTokens.size > 0;
    }
  }

  class MockBackpressureManager implements InspectableBackpressureManager {
    stats = {
      pauseCount: 0,
      resumeCount: 0,
      suspendCount: 0,
      forceResumeCount: 0,
    };
    pauseStartTimes = new Map<string, number>();
    pausedIntervals = new Map<string, ReturnType<typeof setTimeout>>();
    suspended = new Set<string>();
    pendingSegments = new Map<string, PendingSegment[]>();
    private activityTiers = new Map<string, "active" | "background">();
    private terminalStatuses = new Map<string, string>();
    emitReliabilityMetric = vi.fn();

    // Accessors the diagnostics (flow-control snapshot) handler reads.
    get terminalStatusesMap(): Map<string, string> {
      return this.terminalStatuses;
    }

    get suspendedSet(): Set<string> {
      return this.suspended;
    }

    constructor(
      private readonly deps: {
        getPauseCoordinator: (id: string) => InspectablePauseCoordinator | undefined;
        sendEvent: (event: unknown) => void;
      }
    ) {
      hostState.backpressureManagers.push(this);
    }

    getPauseStartTime(id: string): number | undefined {
      return this.pauseStartTimes.get(id);
    }

    setPauseStartTime(id: string, time: number): void {
      this.pauseStartTimes.set(id, time);
    }

    deletePauseStartTime(id: string): void {
      this.pauseStartTimes.delete(id);
    }

    getPausedInterval(id: string): ReturnType<typeof setTimeout> | undefined {
      return this.pausedIntervals.get(id);
    }

    setPausedInterval(id: string, timer: ReturnType<typeof setTimeout>): void {
      this.pausedIntervals.set(id, timer);
    }

    deletePausedInterval(id: string): void {
      this.pausedIntervals.delete(id);
    }

    isPaused(id: string): boolean {
      return this.pausedIntervals.has(id);
    }

    isSuspended(id: string): boolean {
      return this.suspended.has(id);
    }

    setSuspended(id: string): void {
      this.suspended.add(id);
    }

    clearSuspended(id: string): void {
      this.suspended.delete(id);
    }

    getActivityTier(id: string): "active" | "background" {
      return this.activityTiers.get(id) ?? "active";
    }

    setActivityTier(id: string, tier: "active" | "background"): void {
      this.activityTiers.set(id, tier);
    }

    enqueuePendingSegment(id: string, segment: PendingSegment): boolean {
      const queue = this.pendingSegments.get(id) ?? [];
      queue.push(segment);
      this.pendingSegments.set(id, queue);
      return true;
    }

    hasPendingSegments(id: string): boolean {
      return (this.pendingSegments.get(id)?.length ?? 0) > 0;
    }

    getPendingSegments(id: string): PendingSegment[] | undefined {
      return this.pendingSegments.get(id);
    }

    consumePendingBytes(id: string, bytes: number): void {
      if (bytes <= 0) return;
      const queue = this.pendingSegments.get(id);
      if (!queue || queue.length === 0) return;
    }

    clearPendingVisual(id: string): void {
      this.pendingSegments.delete(id);
    }

    emitTerminalStatus(
      id: string,
      status: string,
      bufferUtilization?: number,
      pauseDuration?: number
    ): void {
      if (this.terminalStatuses.get(id) === status) {
        return;
      }
      this.terminalStatuses.set(id, status);
      this.deps.sendEvent({
        type: "terminal-status",
        id,
        status,
        bufferUtilization,
        pauseDuration,
        timestamp: Date.now(),
      });
    }

    suspendVisualStream(
      id: string,
      _reason: string,
      utilization?: number,
      pauseDuration?: number
    ): void {
      this.deps.getPauseCoordinator(id)?.resume("backpressure");
      const timer = this.pausedIntervals.get(id);
      if (timer) {
        clearTimeout(timer);
      }
      this.pausedIntervals.delete(id);
      this.pauseStartTimes.delete(id);
      this.suspended.add(id);
      this.pendingSegments.delete(id);
      this.stats.suspendCount++;
      this.emitTerminalStatus(id, "suspended", utilization, pauseDuration);
    }

    cleanupTerminal(id: string): void {
      const timer = this.pausedIntervals.get(id);
      if (timer) {
        clearTimeout(timer);
      }
      this.pausedIntervals.delete(id);
      this.pauseStartTimes.delete(id);
      this.suspended.delete(id);
      this.pendingSegments.delete(id);
      this.activityTiers.delete(id);
      this.terminalStatuses.delete(id);
    }

    dispose(): void {
      for (const timer of this.pausedIntervals.values()) {
        clearTimeout(timer);
      }
      this.pausedIntervals.clear();
      this.pauseStartTimes.clear();
      this.suspended.clear();
      this.pendingSegments.clear();
      this.activityTiers.clear();
      this.terminalStatuses.clear();
    }
  }

  class MockIpcQueueManager implements InspectableIpcQueueManager {
    queuedBytes = new Map<string, number>();
    hiddenQueuedBytes = new Map<string, number>();
    clearQueue = vi.fn((id: string) => {
      this.queuedBytes.delete(id);
      this.hiddenQueuedBytes.delete(id);
      this.hiddenSkipNotified.delete(id);
    });
    removeBytes = vi.fn((id: string, bytes: number) => {
      const current = this.queuedBytes.get(id) ?? 0;
      const next = Math.max(0, current - bytes);
      if (next === 0) {
        this.queuedBytes.delete(id);
      } else {
        this.queuedBytes.set(id, next);
      }
    });
    tryResume = vi.fn();
    isAtCapacity = vi.fn(() => false);
    addBytes = vi.fn((id: string, bytes: number) => {
      this.queuedBytes.set(id, (this.queuedBytes.get(id) ?? 0) + bytes);
    });
    getUtilization = vi.fn(() => 0);
    applyBackpressure = vi.fn();
    getQueuedBytes = vi.fn((id: string) => this.queuedBytes.get(id) ?? 0);
    addHiddenBytes = vi.fn((id: string, bytes: number) => {
      this.hiddenQueuedBytes.set(id, (this.hiddenQueuedBytes.get(id) ?? 0) + bytes);
    });
    getHiddenQueuedBytes = vi.fn((id: string) => this.hiddenQueuedBytes.get(id) ?? 0);
    isPaused = vi.fn(() => false);
    hiddenSkipNotified = new Set<string>();
    everSkipped = new Set<string>();
    noteHiddenSkip = vi.fn((id: string) => {
      this.everSkipped.add(id);
      if (this.hiddenSkipNotified.has(id)) return false;
      this.hiddenSkipNotified.add(id);
      return true;
    });
    isSkippingHidden = vi.fn((id: string) => this.hiddenSkipNotified.has(id));
    clearHiddenSkip = vi.fn((id: string) => {
      this.hiddenSkipNotified.delete(id);
    });
    hasSkippedHidden = vi.fn((id: string) => this.everSkipped.has(id));
    forgetRepaint = vi.fn((id: string) => {
      this.everSkipped.delete(id);
    });
    dispose = vi.fn();
    getQueueSnapshot = vi.fn(() => ({ totalPendingBytes: 0, perTerminal: [] }));
    deps: { emitReliabilityMetric?: (payload: Record<string, unknown>) => void } | undefined;

    constructor(deps?: { emitReliabilityMetric?: (payload: Record<string, unknown>) => void }) {
      this.deps = deps;
      hostState.ipcQueueManagers.push(this);
    }
  }

  class MockPortQueueManager implements InspectablePortQueueManager {
    pausedIds = new Set<string>();
    events: string[] = [];
    pauseToken: string;

    constructor(
      private readonly deps: {
        getPauseCoordinator: (id: string) => InspectablePauseCoordinator | undefined;
        pauseToken?: string;
        emitReliabilityMetric?: (payload: Record<string, unknown>) => void;
      }
    ) {
      this.pauseToken = deps.pauseToken ?? "port-queue";
      hostState.portQueueManagers.push(this);
    }

    removeBytes = vi.fn();
    tryResume = vi.fn();
    getQueueSnapshot = vi.fn(() => ({ totalPendingBytes: 0, perTerminal: [] }));
    clearQueue = vi.fn((id: string) => {
      this.pausedIds.delete(id);
    });
    resumeAll = vi.fn(() => {
      this.events.push("resumeAll");
      for (const id of this.pausedIds) {
        this.deps.getPauseCoordinator(id)?.resume(this.pauseToken);
      }
      this.pausedIds.clear();
    });
    dispose = vi.fn(() => {
      this.events.push("dispose");
      this.pausedIds.clear();
    });
    getPausedTerminalIds = vi.fn(() => this.pausedIds.values());

    markPaused(id: string): void {
      this.pausedIds.add(id);
      this.deps.getPauseCoordinator(id)?.pause(this.pauseToken);
      // Mirror the real manager: a pause-start rides the reliability-metric
      // funnel, registering this window as a pause SOURCE in the host's
      // per-source tracking map (pausedTerminals closure in pty-host.ts).
      this.deps.emitReliabilityMetric?.({
        terminalId: id,
        metricType: "pause-start",
        timestamp: Date.now(),
      });
    }
  }

  class MockPortBatcher implements InspectablePortBatcher {
    dispose = vi.fn();
    flushTerminal = vi.fn();
    write = vi.fn(() => false);
    // Buffered-but-unflushed bytes, seeded by tests to simulate data batched
    // for a port that is about to close.
    pendingSnapshot: Array<{ id: string; bytes: number; answered?: number[] }> = [];
    getPendingByteSnapshot = vi.fn(() => this.pendingSnapshot);

    constructor() {
      hostState.batchers.push(this);
    }
  }

  class MockResourceGovernor {
    start = vi.fn();
    dispose = vi.fn();
    getSnapshot = vi.fn(() => ({
      isThrottling: false,
      isWarning: false,
      activeProfile: "balanced",
      smoothedUtilizationPercent: null,
      throttleDurationMs: 0,
    }));

    constructor(deps: {
      getDropSnapshot: () => { droppedBytesDelta: number; dataLossCountDelta: number };
      getPausedDurationsSnapshot: () => Array<{ terminalId: string; heldDurationMs: number }>;
    }) {
      hostState.resourceGovernorDeps = deps;
    }
  }

  return {
    ...actual,
    appendEmergencyLog: vi.fn(),
    emergencyLogFatal: vi.fn(),
    metricsEnabled: vi.fn(() => false),
    PtyPauseCoordinator: MockPtyPauseCoordinator,
    BackpressureManager: MockBackpressureManager,
    IpcQueueManager: MockIpcQueueManager,
    PortQueueManager: MockPortQueueManager,
    PortBatcher: MockPortBatcher,
    ResourceGovernor: MockResourceGovernor,
    parseSpawnError: vi.fn(() => "spawn error"),
    toHostSnapshot: vi.fn(() => null),
  };
});

import { BACKPRESSURE_SAFETY_TIMEOUT_MS, metricsEnabled } from "../pty-host/index.js";
import { getPtyPool } from "../services/PtyPool.js";

const originalParentPortDescriptor = Object.getOwnPropertyDescriptor(process, "parentPort");
const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const originalMaxListeners = process.getMaxListeners();
process.setMaxListeners(50);

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function loadHost(): Promise<MockParentPort> {
  vi.resetModules();
  hostState.reset();
  const parentPort = createParentPort();
  hostState.currentParentPort = parentPort;
  Object.defineProperty(process, "parentPort", {
    value: parentPort,
    configurable: true,
  });
  await import("../pty-host.js");
  await flushMicrotasks();
  return parentPort;
}

function terminalStatusPayloads(parentPort: MockParentPort): Array<Record<string, unknown>> {
  return parentPort.postMessage.mock.calls
    .map((call: unknown[]) => call[0])
    .filter(
      (payload: unknown): payload is Record<string, unknown> =>
        typeof payload === "object" &&
        payload !== null &&
        (payload as { type?: string }).type === "terminal-status"
    );
}

function dataPayloads(
  parentPort: MockParentPort,
  type: "data" | "data-mirror" = "data"
): Array<Record<string, unknown>> {
  return parentPort.postMessage.mock.calls
    .map((call: unknown[]) => call[0])
    .filter(
      (payload: unknown): payload is Record<string, unknown> =>
        typeof payload === "object" &&
        payload !== null &&
        (payload as { type?: string }).type === type
    );
}

describe("pty-host adversarial", () => {
  // The host exits itself after teardown; stub that so the worker survives and
  // the exit stays observable.
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let baselineSigtermListeners: Array<(...args: unknown[]) => void>;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    exitBatch.outcome = null;
    baselineSigtermListeners = process.listeners("SIGTERM") as Array<(...args: unknown[]) => void>;
    vi.useFakeTimers();
    vi.mocked(getPtyPool).mockClear();
    // Restore the module-default (metrics off) so per-test overrides don't leak.
    vi.mocked(metricsEnabled).mockReturnValue(false);
  });

  afterEach(async () => {
    hostState.currentParentPort?.emit("message", { type: "dispose" });
    await flushMicrotasks();
    hostState.currentParentPort?.removeAllListeners();
    for (const listener of process.listeners("SIGTERM")) {
      if (!baselineSigtermListeners.includes(listener as (...args: unknown[]) => void)) {
        process.off("SIGTERM", listener);
      }
    }
    exitSpy.mockRestore();
    if (originalParentPortDescriptor) {
      Object.defineProperty(process, "parentPort", originalParentPortDescriptor);
    } else {
      delete (process as unknown as { parentPort?: unknown }).parentPort;
    }
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, "platform", originalPlatformDescriptor);
    }
    vi.useRealTimers();
  });

  afterAll(() => {
    process.setMaxListeners(originalMaxListeners);
  });

  it("FORWARDS_THE_TERMINAL_CLOSING_MARK_TO_MAIN_ONLY_WHEN_SET (#17193)", async () => {
    const parentPort = await loadHost();
    const { events } = await import("../services/events.js");
    const edge = {
      terminalId: "gate",
      state: "idle",
      previousState: "working",
      timestamp: 1_000,
      trigger: "exit",
      confidence: 1,
    } as const;

    events.emit("agent:state-changed", { ...edge, terminalClosing: true });
    events.emit("agent:state-changed", edge);

    const forwarded = parentPort.postMessage.mock.calls
      .map((call: unknown[]) => call[0] as { type?: string; terminalClosing?: unknown })
      .filter((payload) => payload?.type === "agent-state");
    expect(forwarded.map((payload) => payload.terminalClosing)).toEqual([true, undefined]);
    expect("terminalClosing" in forwarded[1]!).toBe(false);
  });

  it("DISPOSE_FINISHES_TEARDOWN_THEN_EXITS (#13167)", async () => {
    const parentPort = await loadHost();
    const manager = hostState.currentPtyManager as MiniEmitter & { dispose: TestMock };

    parentPort.emit("message", { type: "dispose" });
    await flushMicrotasks();

    expect(manager.dispose).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(manager.dispose.mock.invocationCallOrder[0]).toBeLessThan(
      exitSpy.mock.invocationCallOrder[0]
    );
  });

  it("FAILED_TEARDOWN_DOES_NOT_EXIT_CLEAN (#13167)", async () => {
    const parentPort = await loadHost();
    const manager = hostState.currentPtyManager as MiniEmitter & { dispose: TestMock };
    manager.dispose.mockImplementation(() => {
      throw new Error("tree-kill failed");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    parentPort.emit("message", { type: "dispose" });
    await flushMicrotasks();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(0);
    errorSpy.mockRestore();
  });

  it("SIGTERM_RUNS_TEARDOWN_ONCE_AND_EXITS_SIGNALLED (#13167)", async () => {
    // The POSIX contract: teardown and exit in the signal's own tick. Windows
    // awaits its exit batch first (WINDOWS_* cases below).
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const parentPort = await loadHost();
    const manager = hostState.currentPtyManager as MiniEmitter & { dispose: TestMock };
    const hostSigterm = process
      .listeners("SIGTERM")
      .find(
        (listener) => !baselineSigtermListeners.includes(listener as (...args: unknown[]) => void)
      );
    expect(hostSigterm).toBeTypeOf("function");

    (hostSigterm as () => void)();
    expect(manager.dispose).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(143);

    // A dispose request racing the signal must not tear down twice.
    parentPort.emit("message", { type: "dispose" });
    await flushMicrotasks();
    expect(manager.dispose).toHaveBeenCalledTimes(1);
  });

  it("WINDOWS_UNCONFIRMED_EXIT_KILLS_GO_TO_MAIN_AND_EXIT_UNCLEAN", async () => {
    // A batch stuck behind a slow run: its helper dies with this host, so the
    // identified roots go to Main, and the exit does not claim a clean teardown.
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const roots = [{ pid: 7_100_001, startTime: 1_760_256_000_123_456 }];
    exitBatch.outcome = { unfinished: roots, abandoned: 0 };
    const parentPort = await loadHost();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    parentPort.emit("message", { type: "dispose" });
    await vi.advanceTimersByTimeAsync(0);

    expect(parentPort.postMessage).toHaveBeenCalledWith({ type: "tree-kill-handoff", roots });
    // The message is on its way before the host goes.
    expect(exitSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(0);
    warnSpy.mockRestore();
  });

  it("WINDOWS_CONFIRMED_EXIT_KILLS_EXIT_CLEAN_WITHOUT_HANDOFF", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    exitBatch.outcome = { unfinished: [], abandoned: 0 };
    const parentPort = await loadHost();

    parentPort.emit("message", { type: "dispose" });
    await vi.advanceTimersByTimeAsync(0);

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(
      parentPort.postMessage.mock.calls.some(
        ([payload]: unknown[]) => (payload as { type?: string })?.type === "tree-kill-handoff"
      )
    ).toBe(false);
  });

  it("WINDOWS_READY_WAITS_FOR_THE_DEFAULT_SHELL", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    let shellFound: (shell: string) => void = () => {};
    prewarmWindowsShell.mockImplementationOnce(
      () => new Promise<string>((resolve) => (shellFound = resolve))
    );

    const parentPort = await loadHost();
    // Restored terminals spawn on "ready": not before the shell they open in is known.
    expect(parentPort.postMessage).not.toHaveBeenCalledWith({ type: "ready" });

    shellFound("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    await flushMicrotasks();
    await flushMicrotasks();
    expect(parentPort.postMessage).toHaveBeenCalledWith({ type: "ready" });
  });

  it("WINDOWS_STARTUP_SKIPS_PTY_POOL", async () => {
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });

    const parentPort = await loadHost();

    expect(parentPort.postMessage).toHaveBeenCalledWith({ type: "ready" });
    expect(getPtyPool).not.toHaveBeenCalled();
    const manager = hostState.currentPtyManager as MiniEmitter & { setPtyPool: TestMock };
    expect(manager.setPtyPool).not.toHaveBeenCalled();
  });

  it("SAB_ACK_TIMEOUT_SUSPENDS_STREAM", async () => {
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", {
      type: "init-buffers",
      visualBuffers: [SharedRingBuffer.create(64)],
      visualSignalBuffer: new SharedArrayBuffer(4),
    });
    await flushMicrotasks();

    // Use the smallest legal ring (64 bytes) plus a payload whose framed
    // packet (5-byte header + 60 bytes) cannot fit, so the write is rejected
    // and the segment lands in the pending queue — exactly what this test
    // wants to exercise.
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(60));

    const backpressure = hostState.backpressureManagers[0];
    expect(backpressure.hasPendingSegments("t1")).toBe(true);

    vi.advanceTimersByTime(BACKPRESSURE_SAFETY_TIMEOUT_MS);
    await flushMicrotasks();

    const statusPayloads = terminalStatusPayloads(parentPort);
    expect(terminal.ptyProcess.pause).toHaveBeenCalledTimes(1);
    expect(statusPayloads.map((payload) => payload.status)).toEqual([
      "paused-backpressure",
      "suspended",
    ]);
    expect(statusPayloads.some((payload) => payload.status === "running")).toBe(false);
  });

  it("IPC_QUEUE_FULL_EMITS_DATA_LOSS_STATUS", async () => {
    // Metrics on for the baseline case; the drop pulse itself passes
    // forceEmit so it would fire either way (see the gate-bypass test
    // below), and the data-loss status event is ungated regardless.
    vi.mocked(metricsEnabled).mockReturnValue(true);
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    // Force the IPC fallback path to consider the queue full. No init-buffers
    // means the SAB write loop never runs, so visualWritten stays false and
    // the IPC fallback branch is the only data sink.
    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.isAtCapacity.mockReturnValue(true);
    ipcQueue.getUtilization.mockReturnValue(100);
    parentPort.postMessage.mockClear();

    const payload = "a".repeat(123);
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", payload);
    await flushMicrotasks();

    const statusPayloads = terminalStatusPayloads(parentPort);
    const dataLoss = statusPayloads.filter((p) => p.status === "data-loss");
    expect(dataLoss).toHaveLength(1);
    expect(dataLoss[0]).toMatchObject({
      type: "terminal-status",
      id: "t1",
      status: "data-loss",
      droppedBytes: payload.length,
    });

    // The reliability metric must still fire alongside the new status event —
    // existing telemetry consumers must keep working. The host funnel
    // (`emitReliabilityMetricWithTracking`) TERMINATES the chain by emitting
    // the wire event directly via sendEvent; it must NOT re-enter the manager
    // (which in prod is wired with its `emitReliabilityMetric` dep pointing
    // back at this same funnel — re-entering would recurse to a stack
    // overflow). So we assert on the actual wire event, not the manager
    // method, and confirm the manager was never re-invoked by the funnel.
    const reliabilityEvents = parentPort.postMessage.mock.calls
      .map((call: unknown[]) => call[0])
      .filter(
        (msg: unknown): msg is Record<string, unknown> =>
          typeof msg === "object" &&
          msg !== null &&
          (msg as { type?: string }).type === "terminal-reliability-metric"
      );
    expect(reliabilityEvents).toHaveLength(1);
    expect(reliabilityEvents[0]).toMatchObject({
      type: "terminal-reliability-metric",
      payload: {
        terminalId: "t1",
        metricType: "ipc-cap-drop",
        bufferUtilization: 100,
      },
    });
    // The funnel does NOT route back through the manager — that path is the
    // production recursion cycle and must stay broken.
    const backpressure = hostState.backpressureManagers[0];
    expect(backpressure.emitReliabilityMetric).not.toHaveBeenCalled();

    // Drop path returns early, so addBytes and the data event are never sent.
    expect(ipcQueue.addBytes).not.toHaveBeenCalled();
    const dataEvents = parentPort.postMessage.mock.calls
      .map((call: unknown[]) => call[0])
      .filter(
        (msg: unknown) =>
          typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "data"
      );
    expect(dataEvents).toHaveLength(0);
  });

  it("IPC_QUEUE_FULL_METRIC_BYPASSES_METRIC_GATE", async () => {
    // The drop pulse is a data-loss signal: it must reach the wire even
    // when metrics are gated off (forceEmit contract, #9902).
    vi.mocked(metricsEnabled).mockReturnValue(false);
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.isAtCapacity.mockReturnValue(true);
    ipcQueue.getUtilization.mockReturnValue(100);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(64));
    await flushMicrotasks();

    const reliabilityEvents = parentPort.postMessage.mock.calls
      .map((call: unknown[]) => call[0])
      .filter(
        (msg: unknown): msg is Record<string, unknown> =>
          typeof msg === "object" &&
          msg !== null &&
          (msg as { type?: string }).type === "terminal-reliability-metric"
      );
    expect(reliabilityEvents).toHaveLength(1);
    expect(reliabilityEvents[0]).toMatchObject({
      payload: { terminalId: "t1", metricType: "ipc-cap-drop" },
    });
  });

  it("IPC_QUEUE_FULL_DROPPED_BYTES_USES_UTF8_BYTE_COUNT", async () => {
    // Multi-byte chars must report UTF-8 byte count, not JS string length.
    // Using payload.length here would silently mis-report drops for any
    // non-ASCII output (CJK terminals, emoji, accented characters).
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.isAtCapacity.mockReturnValue(true);
    ipcQueue.getUtilization.mockReturnValue(100);
    parentPort.postMessage.mockClear();

    const payload = "⚠".repeat(10); // 10 chars, 30 UTF-8 bytes
    expect(payload.length).toBe(10);
    expect(Buffer.byteLength(payload, "utf8")).toBe(30);

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", payload);
    await flushMicrotasks();

    const dataLoss = terminalStatusPayloads(parentPort).filter((p) => p.status === "data-loss");
    expect(dataLoss).toHaveLength(1);
    expect(dataLoss[0].droppedBytes).toBe(30);
  });

  it("IPC_QUEUE_FULL_BYPASSES_TERMINAL_STATUS_DEDUP", async () => {
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.isAtCapacity.mockReturnValue(true);
    ipcQueue.getUtilization.mockReturnValue(100);
    parentPort.postMessage.mockClear();

    // Two consecutive drops on the same terminal must produce two distinct
    // data-loss events. BackpressureManager.emitTerminalStatus dedup would
    // collapse repeated identical statuses, so the drop site must call
    // sendEvent directly to bypass it.
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(50));
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "b".repeat(80));
    await flushMicrotasks();

    const dataLoss = terminalStatusPayloads(parentPort).filter((p) => p.status === "data-loss");
    expect(dataLoss).toHaveLength(2);
    expect(dataLoss[0].droppedBytes).toBe(50);
    expect(dataLoss[1].droppedBytes).toBe(80);
  });

  it("flags output as echo or recent-input by its own terminal's input age (#12518)", async () => {
    const parentPort = await loadHost();
    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: { projectId: "project-1" } });
    parentPort.emit("message", { type: "spawn", id: "t2", options: { projectId: "project-1" } });
    await flushMicrotasks();
    const batcher = hostState.batchers[0];
    batcher.write.mockReturnValue(true);

    // Emit one chunk for t1 whose last input was `ageMs` ago; the batcher's
    // last two args are (interactive, recentInput).
    async function flagsForInputAge(ageMs: number | undefined): Promise<void> {
      hostState.terminals.get("t1")!.lastInputTime =
        ageMs === undefined ? undefined : Date.now() - ageMs;
      batcher.write.mockClear();
      (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "x");
      await flushMicrotasks();
    }

    await flagsForInputAge(49);
    expect(batcher.write).toHaveBeenLastCalledWith("t1", expect.anything(), 1, true, true, true);
    await flagsForInputAge(50);
    expect(batcher.write).toHaveBeenLastCalledWith("t1", expect.anything(), 1, true, false, true);
    await flagsForInputAge(999);
    expect(batcher.write).toHaveBeenLastCalledWith("t1", expect.anything(), 1, true, false, true);
    await flagsForInputAge(1000);
    expect(batcher.write).toHaveBeenLastCalledWith("t1", expect.anything(), 1, true, false, false);
    await flagsForInputAge(undefined);
    expect(batcher.write).toHaveBeenLastCalledWith("t1", expect.anything(), 1, true, false, false);

    // A sibling without recent input of its own gets neither flag, whatever
    // the other terminal is doing.
    hostState.terminals.get("t1")!.lastInputTime = Date.now();
    hostState.terminals.get("t2")!.lastInputTime = Date.now() - 5_000;
    batcher.write.mockClear();
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t2", "y");
    await flushMicrotasks();
    expect(batcher.write).toHaveBeenLastCalledWith("t2", expect.anything(), 1, true, false, false);
  });

  it("IPC_DATA_MIRROR_DELIVERS_BACKGROUND_TERMINAL_OUTPUT", async () => {
    // EXPERIMENT (hibernation teardown): a terminal tagged "background" no longer
    // has its visual stream suppressed — the producer gate streams live. So the
    // chunk reaches the connected window's batcher (visualWritten=true), which in
    // turn re-enables the Main-process-only "data-mirror" copy DevPreview's
    // UrlDetector reads. The mirror never travels as a "data" event (that would
    // be re-broadcast into every renderer's xterm a second time).
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: { projectId: "project-1" } });
    parentPort.emit("message", { type: "set-ipc-data-mirror", id: "t1", enabled: true });
    parentPort.emit("message", { type: "set-activity-tier", id: "t1", tier: "background" });
    await flushMicrotasks();

    // The lone window owns no project → it is a fan-out target; let its batcher
    // accept the chunk so the live visual path delivers it.
    const batcher = hostState.batchers[0];
    batcher.write.mockReturnValue(true);

    parentPort.postMessage.mockClear();
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "http://localhost:4173\n");
    await flushMicrotasks();

    // The visual stream delivered live to the renderer port despite the
    // "background" tag — background no longer suppresses it.
    expect(batcher.write).toHaveBeenCalled();
    // Mirror copies travel as Main-process-only "data-mirror" events — a
    // plain "data" event here would be re-broadcast to every renderer view.
    expect(dataPayloads(parentPort)).toHaveLength(0);
    expect(dataPayloads(parentPort, "data-mirror")).toEqual([
      expect.objectContaining({
        type: "data-mirror",
        id: "t1",
        data: "http://localhost:4173\n",
      }),
    ]);
  });

  it("BACKGROUND_TRANSITION_DOES_NOT_CLEAR_QUEUE_HOLDS", async () => {
    // EXPERIMENT (hibernation teardown step 1): a background transition no longer
    // clears the port/IPC queues. The producer gate now streams unconditionally,
    // so a backgrounded pane keeps receiving live bytes and the renderer keeps
    // acking them — clearing the queues here would drop genuinely in-flight bytes
    // on the live path. (Previously the queues were cleared because the ingest
    // held chunks without acking while backgrounded; that hold is gone.)
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: { projectId: "project-1" } });
    await flushMicrotasks();

    parentPort.emit("message", { type: "set-activity-tier", id: "t1", tier: "background" });
    await flushMicrotasks();

    expect(hostState.ipcQueueManagers[0].clearQueue).not.toHaveBeenCalled();
    expect(hostState.portQueueManagers[0].clearQueue).not.toHaveBeenCalled();
  });

  it("LATE_ACK_AFTER_TIMEOUT_IS_IGNORED", async () => {
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", {
      type: "init-buffers",
      visualBuffers: [SharedRingBuffer.create(64)],
      visualSignalBuffer: new SharedArrayBuffer(4),
    });
    await flushMicrotasks();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(60));
    vi.advanceTimersByTime(BACKPRESSURE_SAFETY_TIMEOUT_MS);
    await flushMicrotasks();

    const resumeCallsBefore = terminal.ptyProcess.resume.mock.calls.length;
    const statusCountBefore = terminalStatusPayloads(parentPort).length;

    parentPort.emit("message", { type: "acknowledge-data", id: "t1", byteCount: 60 });
    await flushMicrotasks();

    expect(terminal.ptyProcess.resume).toHaveBeenCalledTimes(resumeCallsBefore);
    expect(terminalStatusPayloads(parentPort)).toHaveLength(statusCountBefore);
  });

  it("FORCE_RESUME_CLEARS_STALLED_STATE", async () => {
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    const coordinator = hostState.coordinators[0];
    const backpressure = hostState.backpressureManagers[0];
    const ipcQueue = hostState.ipcQueueManagers[0];
    coordinator.pause("backpressure");
    backpressure.emitTerminalStatus("t1", "suspended", 100, 0);
    backpressure.setPauseStartTime("t1", Date.now() - 750);
    backpressure.setPausedInterval(
      "t1",
      setTimeout(() => undefined, 60_000)
    );
    backpressure.setSuspended("t1");
    backpressure.enqueuePendingSegment("t1", {
      data: new Uint8Array([1, 2, 3]),
      offset: 0,
    });
    ipcQueue.queuedBytes.set("t1", 42);
    parentPort.postMessage.mockClear();

    parentPort.emit("message", { type: "force-resume", id: "t1" });
    await flushMicrotasks();

    const runningPayloads = terminalStatusPayloads(parentPort).filter(
      (payload) => payload.status === "running"
    );
    expect(coordinator.forceReleaseAll).toHaveBeenCalledTimes(1);
    expect(ipcQueue.clearQueue).toHaveBeenCalledWith("t1");
    expect(backpressure.hasPendingSegments("t1")).toBe(false);
    expect(backpressure.isSuspended("t1")).toBe(false);
    expect(runningPayloads).toHaveLength(1);
    // The held duration now rides on the wire `pause-end` reliability metric
    // (issue #9898: the source-of-truth for held duration moved from the
    // SAB-only `backpressureManager.getPauseStartTime()` map to the
    // multi-source closure `pausedTerminals` map maintained by
    // `emitReliabilityMetricWithTracking`). The running status no longer
    // carries `pauseDuration` — the renderer reads the metric, not the status.
    expect(runningPayloads[0].pauseDuration).toBeUndefined();
    // The held duration now rides on the wire `pause-end` reliability metric
    // (issue #9898: the source-of-truth moved from the SAB-only
    // `backpressureManager.getPauseStartTime()` map to the multi-source
    // closure `pausedTerminals` map maintained by
    // `emitReliabilityMetricWithTracking`). The manager's `emitReliabilityMetric`
    // is the funnel entry point in production — assert it was called with a
    // `pause-end` metric (the dep then populates `durationMs` and emits to the
    // wire, which is tested in isolation at the funnel boundary).
    expect(backpressure.emitReliabilityMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalId: "t1",
        metricType: "pause-end",
      })
    );
  });

  it("PORT_REPLACE_DROPS_STALE_ACKS", async () => {
    const parentPort = await loadHost();
    const portA = createRendererPort();
    const portB = createRendererPort();

    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [portA],
    });
    await flushMicrotasks();
    const oldQueueManager = hostState.portQueueManagers[0];
    const oldBatcher = hostState.batchers[0];

    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [portB],
    });
    await flushMicrotasks();
    const activeQueueManager = hostState.portQueueManagers[1];
    const activeRemoveBefore = activeQueueManager.removeBytes.mock.calls.length;

    portA.emit("message", { type: "ack", id: "t1", bytes: 5 });

    expect(oldBatcher.dispose).toHaveBeenCalledTimes(1);
    expect(oldQueueManager.resumeAll).toHaveBeenCalledTimes(1);
    expect(activeQueueManager.removeBytes).toHaveBeenCalledTimes(activeRemoveBefore);
  });

  it("EXPLICIT_DISCONNECT_PLUS_PORT_CLOSE_IS_IDEMPOTENT", async () => {
    const parentPort = await loadHost();
    const port = createRendererPort();

    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [port],
    });
    await flushMicrotasks();
    const queueManager = hostState.portQueueManagers[0];
    const batcher = hostState.batchers[0];

    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();
    port.emit("close");

    expect(batcher.dispose).toHaveBeenCalledTimes(1);
    expect(queueManager.resumeAll).toHaveBeenCalledTimes(1);
    expect(queueManager.dispose).toHaveBeenCalledTimes(1);
    expect(port.close).toHaveBeenCalledTimes(1);
  });

  it("DISPOSE_RELEASES_RENDERER_PAUSE_HOLDS", async () => {
    const parentPort = await loadHost();
    const terminal = createTerminal("t1");
    hostState.terminals.set("t1", terminal);

    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [createRendererPort()],
    });
    await flushMicrotasks();

    const queueManager = hostState.portQueueManagers[0];
    queueManager.markPaused("t1");

    parentPort.emit("message", { type: "dispose" });
    await flushMicrotasks();

    expect(queueManager.events).toEqual(["resumeAll", "dispose"]);
    expect(terminal.ptyProcess.resume).toHaveBeenCalledTimes(1);
  });

  it("CACHED_DUPLICATE_KEEPS_THE_IPC_FALLBACK_OPEN (#12557)", async () => {
    // A project open in two windows, where the second window switched away and
    // now holds it CACHED. That cached view lost its window's MessagePort to
    // whichever view went active, so the project-scoped IPC fallback is its
    // only transport — but window 1's batcher accepting the chunk sets
    // `visualWritten`, which used to suppress that fallback for everyone. The
    // cached copy then received neither path and went permanently silent.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-2" });
    // Main's view registry — not the host — is what knows window 2 kept a
    // cached copy of project-1; `windowProjectMap` only holds active projects.
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    const batcher = hostState.batchers[0];
    batcher.write.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "working... step 1\r\n");
    await flushMicrotasks();

    // Window 1 still gets it on its port — the fast path is untouched.
    expect(batcher.write).toHaveBeenCalled();
    // And the fallback runs anyway, naming window 1 so Main can drop its
    // port-holding view from the fan-out instead of double-delivering.
    expect(dataPayloads(parentPort)).toEqual([
      expect.objectContaining({
        type: "data",
        id: "t1",
        data: "working... step 1\r\n",
        portDeliveredWebContentsIds: [101],
      }),
    ]);
  });

  it("NO_CACHED_DUPLICATE_LEAVES_THE_FALLBACK_SUPPRESSED (#12557)", async () => {
    // The common case must not change: with no cached view of the terminal's
    // project anywhere, a port acceptance still suppresses the IPC fallback
    // entirely. Otherwise every chunk would pay a second main-process hop.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portA = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-9"],
    });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(0);
  });

  it("CACHED_VIEW_PROJECTS_IS_A_REPLACE_NOT_A_MERGE (#12557)", async () => {
    // Main recomputes the whole set from its registry, so a later push that
    // omits project-1 means its cached view is gone. Merging would leave the
    // fallback open for that project forever.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portA = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();
    hostState.batchers[0].write.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    // Prove the first message took effect, or "suppressed after clearing"
    // would also pass an implementation that ignored both messages.
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "before\r\n");
    await flushMicrotasks();
    expect(dataPayloads(parentPort)).toHaveLength(1);

    parentPort.emit("message", { type: "set-fallback-eligible-projects", projectIds: [] });
    await flushMicrotasks();
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "after\r\n");
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(0);
  });

  it("CACHED_DUPLICATE_FALLBACK_SUPPRESSES_THE_SATURATION_PULSE (#12557)", async () => {
    // A window whose batcher rejected the chunk normally gets a data-loss
    // pulse, which paints a yellow discontinuity marker. When the cached-view
    // fallback runs, that window's view receives the bytes over IPC after all
    // — the marker would be a lie about data that did arrive.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-1" });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    // Window 1's batcher accepts, window 2's rejects.
    hostState.batchers[0].write.mockReturnValue(true);
    hostState.batchers[1].write.mockReturnValue(false);
    portA.postMessage.mockClear();
    portB.postMessage.mockClear();
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    const pulses = portB.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown) =>
          typeof m === "object" && m !== null && (m as { status?: string }).status === "data-loss"
      );
    expect(pulses).toHaveLength(0);
    // Only window 1 took it on a port, so only window 1 is excluded downstream.
    expect(dataPayloads(parentPort)).toEqual([
      expect.objectContaining({ type: "data", id: "t1", portDeliveredWebContentsIds: [101] }),
    ]);
  });

  it("SUPPLEMENTARY_FALLBACK_NEVER_APPLIES_BACKPRESSURE (#12557)", async () => {
    // The IPC ledger is drained by whoever receives the IPC copy. Here that is
    // only the port-less duplicate, which may be a frozen renderer that never
    // acks. Letting that reach applyBackpressure would pause the PTY and stall
    // the healthy primary window on a background view's progress.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.applyBackpressure.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(1);
    expect(ipcQueue.applyBackpressure).not.toHaveBeenCalled();
  });

  it("PRIMARY_FALLBACK_STILL_APPLIES_BACKPRESSURE (#12557)", async () => {
    // The guard above must be scoped to the supplementary case: when the IPC
    // copy is the ONLY delivery to the view on screen (its port is saturated),
    // its ledger is the real flow control again.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(false);
    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.applyBackpressure.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(1);
    expect(ipcQueue.applyBackpressure).toHaveBeenCalled();
  });

  it("HIDDEN_PROJECT_FALLBACK_NEVER_APPLIES_BACKPRESSURE (#16497)", async () => {
    // Project-filtered away from the only window: the IPC copy reaches cached
    // views alone, which may drain on throttled timers or never. Pausing for
    // them would hold a busy agent in back-to-back safety-timer cycles.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createAgentTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-2" });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.applyBackpressure.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(1);
    expect(ipcQueue.addHiddenBytes).toHaveBeenCalledWith("t1", "step\r\n".length);
    expect(ipcQueue.addBytes).not.toHaveBeenCalled();
    expect(ipcQueue.applyBackpressure).not.toHaveBeenCalled();
  });

  it("WINDOW_CLOSED_AFTER_ITS_PORT_FAILED_STOPS_SHOWING_ITS_PROJECT (#16497)", async () => {
    // Window 1 shows project-1 and loses its port; window 2 shows project-2.
    // Closing window 1 then has no connection to tear down, but must still
    // forget that it showed project-1, or project-1 counts as on screen and
    // its output stays on the pausing primary path.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createAgentTerminal("t1", "project-1"));
    const port1 = createRendererPort();
    const port2 = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port1],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [port2],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-2" });
    await flushMicrotasks();

    port1.emit("close");
    await flushMicrotasks();
    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.applyBackpressure.mockClear();
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();
    // Still shown in window 1: its view reads the primary IPC copy.
    expect(ipcQueue.applyBackpressure).toHaveBeenCalled();
    expect(ipcQueue.addHiddenBytes).not.toHaveBeenCalled();

    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();
    ipcQueue.applyBackpressure.mockClear();
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(ipcQueue.addHiddenBytes).toHaveBeenCalledWith("t1", "step\r\n".length);
    expect(ipcQueue.applyBackpressure).not.toHaveBeenCalled();
  });

  it("HIDDEN_PROJECT_OVER_BUDGET_SKIPS_WITH_ONE_REPAINT_NOTICE (#16497)", async () => {
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createAgentTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-2" });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.hiddenQueuedBytes.set("t1", IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES);
    parentPort.postMessage.mockClear();

    for (let i = 0; i < 3; i++) {
      (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    }
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(0);
    expect(ipcQueue.applyBackpressure).not.toHaveBeenCalled();
    const statuses = terminalStatusPayloads(parentPort);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      id: "t1",
      status: "data-loss",
      reason: HIDDEN_VIEW_SKIP_REASON,
    });

    // Showing the project again clears what its cached views never acked.
    parentPort.emit("message", { type: "project-switch", windowId: 1, projectId: "project-1" });
    await flushMicrotasks();
    expect(ipcQueue.clearQueue).toHaveBeenCalledWith("t1");
    expect(ipcQueue.hiddenQueuedBytes.get("t1")).toBeUndefined();
  });

  it.each([
    ["skips", undefined],
    ["keeps budgeted copies under the rollback", "1"],
  ])("HIDDEN_PROJECT_PLAIN_TERMINAL_%s (#18365)", async (_label, rollback) => {
    vi.stubEnv("DAINTREE_CACHED_VIEW_PLAIN_DELIVERY", rollback);
    try {
      const parentPort = await loadHost();
      hostState.terminals.set("t1", createTerminal("t1", "project-1"));
      const port = createRendererPort();
      parentPort.emit("message", {
        data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
        ports: [port],
      });
      parentPort.emit("message", {
        type: "set-active-project",
        windowId: 1,
        projectId: "project-2",
      });
      parentPort.emit("message", {
        type: "set-cached-view-projects",
        projectIds: ["project-1"],
      });
      await flushMicrotasks();
      parentPort.postMessage.mockClear();

      for (let i = 0; i < 3; i++) {
        (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
      }
      await flushMicrotasks();

      const notices = terminalStatusPayloads(parentPort).filter(
        (payload) => payload.reason === HIDDEN_VIEW_SKIP_REASON
      );
      // The terminal keeps its final screen on exit while its views owe a
      // repaint of what was skipped.
      const keepsFinalScreen = (
        hostState.currentPtyManager as unknown as { setFinalScreenKeeper: TestMock }
      ).setFinalScreenKeeper.mock.calls[0]![0] as (id: string) => boolean;
      if (rollback) {
        expect(dataPayloads(parentPort)).toHaveLength(3);
        expect(notices).toHaveLength(0);
        expect(keepsFinalScreen("t1")).toBe(false);
      } else {
        expect(dataPayloads(parentPort)).toHaveLength(0);
        expect(notices).toHaveLength(1);
        expect(keepsFinalScreen("t1")).toBe(true);
      }
      expect(hostState.ipcQueueManagers[0].applyBackpressure).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("SUPPLEMENTARY_FALLBACK_AT_CAPACITY_KEEPS_THE_TERMINAL_LIVE (#12557)", async () => {
    // Dropping the duplicate's copy must not paint a data-loss marker (the
    // pulse is project-scoped and would land on the pane that DID receive the
    // bytes) and must not take the early return that skips semantic analysis.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-ipc-data-mirror", id: "t1", enabled: true });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    hostState.ipcQueueManagers[0].isAtCapacity.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    const pulses = parentPort.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown) =>
          typeof m === "object" && m !== null && (m as { status?: string }).status === "data-loss"
      );
    expect(pulses).toHaveLength(0);
    expect(dataPayloads(parentPort)).toHaveLength(0);
    // No `data` went out, so Main-side monitors still need their mirror copy —
    // the pre-fix behaviour for a port-delivered chunk.
    expect(dataPayloads(parentPort, "data-mirror")).toHaveLength(1);
  });

  it("CACHED_DUPLICATE_FALLBACK_REPLACES_THE_MIRROR_COPY (#12557)", async () => {
    // Exactly one Main-readable copy: UrlDetector reads `data` as well, so a
    // mirror alongside a successful fallback would double-feed it.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-ipc-data-mirror", id: "t1", enabled: true });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(dataPayloads(parentPort)).toHaveLength(1);
    expect(dataPayloads(parentPort, "data-mirror")).toHaveLength(0);
  });

  it("ELIGIBLE_SET_DOES_NOT_FORCE_A_FALLBACK_FOR_A_PROJECTLESS_TERMINAL (#12557)", async () => {
    // A terminal with no project can never be the one a port-less view of some
    // OTHER project is missing, so a non-empty eligible set must not reopen the
    // fallback for it. The window deliberately claims no project, so the
    // terminal is a genuine port target and its acceptance is what would have
    // to be overridden.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1")); // undefined projectId

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(hostState.batchers[0].write).toHaveBeenCalled();
    expect(dataPayloads(parentPort)).toHaveLength(0);
  });

  it("PROJECTLESS_TERMINAL_FALLBACK_CARRIES_NO_ROUTING_HINT (#12557)", async () => {
    // Filtered away from every window that claims a project, so nothing takes
    // it on a port and the fallback is its only path — exactly as before the
    // fix, and with no delivered-window list for Main to act on.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1")); // undefined projectId

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    const payloads = dataPayloads(parentPort);
    expect(payloads).toHaveLength(1);
    expect(payloads[0].portDeliveredWebContentsIds).toBeUndefined();
  });

  it("SUSPENDED_TERMINAL_STAYS_SILENT_WITH_AN_ELIGIBLE_PROJECT (#12557)", async () => {
    // Backpressure suspension outranks the fallback: no port write, no data,
    // no mirror.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-ipc-data-mirror", id: "t1", enabled: true });
    parentPort.emit("message", {
      type: "set-fallback-eligible-projects",
      projectIds: ["project-1"],
    });
    await flushMicrotasks();

    hostState.backpressureManagers[0].setSuspended("t1");
    hostState.batchers[0].write.mockClear();
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "step\r\n");
    await flushMicrotasks();

    expect(hostState.batchers[0].write).not.toHaveBeenCalled();
    expect(dataPayloads(parentPort)).toHaveLength(0);
    expect(dataPayloads(parentPort, "data-mirror")).toHaveLength(0);
  });

  it("PORT_TEARDOWN_TELLS_MAIN_THE_VIEW_LOST_ITS_PORT (#12557)", async () => {
    // Main's port-holder record is what decides whether a view counts as
    // reachable by MessagePort. A teardown the host initiated is invisible to
    // Main, so without this notice a window whose port failed stays ineligible
    // for the fallback and a sibling's acceptance starves it.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    await flushMicrotasks();
    parentPort.postMessage.mockClear();

    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();

    const notices = parentPort.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is { type: string; windowId: number; holderWebContentsId?: number } =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string }).type === "port-disconnected"
      );
    expect(notices).toHaveLength(1);
    expect(notices[0].windowId).toBe(1);
    expect(notices[0].holderWebContentsId).toBe(101);
  });

  it("PORT_REPLACE_NOTICE_NAMES_THE_DEPARTING_HOLDER (#12557)", async () => {
    // Main brokers a replacement pair synchronously — clear holder, connect,
    // postMessage, register the NEW holder — and the host only processes
    // connect-port afterwards. Its port-replace notice therefore always lands
    // after Main has recorded the replacement, so it must name the holder that
    // left; a notice Main cannot identity-match wipes the live record and the
    // window spends the rest of its life with no port holder, running (and
    // never draining) the IPC fallback for every chunk of its project.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [createRendererPort()],
    });
    await flushMicrotasks();
    parentPort.postMessage.mockClear();

    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 102 },
      ports: [createRendererPort()],
    });
    await flushMicrotasks();

    const notices = parentPort.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is { type: string; reason: string; holderWebContentsId?: number } =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string }).type === "port-disconnected"
      );
    expect(notices).toHaveLength(1);
    expect(notices[0].reason).toBe("port-replace");
    expect(notices[0].holderWebContentsId).toBe(101);
    // Main's side of the contract — the notice being ignored against a record
    // that already names 102 — is covered in webContentsRegistry.test.ts.
  });

  it("TIER_CHANGED_BROADCAST_RESPECTS_PROJECT_FILTER", async () => {
    // recomputeActivityTiers must push a tier-changed reconciliation message to
    // exactly the renderer ports that also receive the terminal's data — i.e.
    // the same per-window project filter as the data path. Otherwise the
    // renderer's dedupe baseline goes stale and output freezes (issue #9778).
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    await flushMicrotasks();

    // Window 2 owns project-2 first so the later window-1 recompute is the one
    // under assertion; clear both ports of the intermediate broadcast.
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-2" });
    await flushMicrotasks();
    portA.postMessage.mockClear();
    portB.postMessage.mockClear();

    // Window 1 activates project-1 (t1's project) → recompute → broadcast.
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    await flushMicrotasks();

    const tierA = portA.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is { type: string } =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).type === "tier-changed"
      );
    const tierB = portB.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is { type: string } =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).type === "tier-changed"
      );

    // Window 1 (project-1) is the consumer of t1 — it gets the reconciliation.
    expect(tierA).toContainEqual({ type: "tier-changed", id: "t1", tier: "active" });
    // Window 2 (project-2) is project-filtered away from t1 — nothing leaks to it.
    expect(
      tierB.some(
        (m: unknown) =>
          typeof m === "object" && m !== null && (m as Record<string, unknown>).id === "t1"
      )
    ).toBe(false);
  });

  it("TIER_CHANGED_BROADCAST_TOLERATES_A_CLOSING_PORT", async () => {
    // A port that throws on postMessage (closing mid-iteration) must not block
    // the reconciliation from reaching the other still-open ports. Window 1 is
    // connected first, so it is iterated first and exercises the try/catch.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portThrowing = createRendererPort();
    const portHealthy = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [portThrowing],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2 },
      ports: [portHealthy],
    });
    await flushMicrotasks();

    // Both windows own t1's project, so both are broadcast targets.
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-1" });
    await flushMicrotasks();
    portThrowing.postMessage.mockClear();
    portHealthy.postMessage.mockClear();
    portThrowing.postMessage.mockImplementation(() => {
      throw new Error("port closing");
    });

    // Re-applying window 2's project triggers a fresh recompute + broadcast.
    expect(() =>
      parentPort.emit("message", {
        type: "set-active-project",
        windowId: 2,
        projectId: "project-1",
      })
    ).not.toThrow();
    await flushMicrotasks();

    const tierHealthy = portHealthy.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is { type: string } =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).type === "tier-changed"
      );
    expect(tierHealthy).toContainEqual({ type: "tier-changed", id: "t1", tier: "active" });
  });

  it("RECOMPUTE_WITH_NO_RENDERER_CONNECTIONS_IS_SAFE", async () => {
    // With no connected ports the broadcast loop must no-op without throwing,
    // while tiers are still applied to the backpressure manager.
    const parentPort = await loadHost();
    const backpressure = hostState.backpressureManagers[0];
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    expect(() =>
      parentPort.emit("message", {
        type: "set-active-project",
        windowId: 1,
        projectId: "project-1",
      })
    ).not.toThrow();
    await flushMicrotasks();

    expect(backpressure.getActivityTier("t1")).toBe("active");
  });

  // recomputeActivityTiers (#10857) is scoped to exactly the project that just
  // became foreground (`nextProjectId`) — it force-activates terminals in that
  // project and leaves every other terminal untouched, including a global/
  // shared terminal (undefined projectId) and a "no active project" event
  // (`null`, a pure no-op). Each row covers a distinct project relationship and
  // seeds "background" first, so a green assertion proves recompute either
  // performed a genuine write to "active" (matching row) or genuinely left the
  // terminal alone (every other row) — not a coincidental default.
  const TIER_MATRIX: ReadonlyArray<
    readonly [
      label: string,
      activeProjectId: string | null,
      termProjectId: string | undefined,
      expectedTier: "active" | "background",
    ]
  > = [
    ["no_active_project__global_terminal", null, undefined, "background"],
    ["no_active_project__owned_terminal", null, "project-1", "background"],
    ["active_project__global_terminal", "project-1", undefined, "background"],
    ["active_project__matching_terminal", "project-1", "project-1", "active"],
    ["active_project__foreign_terminal", "project-1", "project-2", "background"],
  ];

  it.each(TIER_MATRIX)(
    "TIER_MATRIX[%s]",
    async (_label, activeProjectId, termProjectId, expectedTier) => {
      const parentPort = await loadHost();
      const backpressure = hostState.backpressureManagers[0];
      hostState.terminals.set("t1", createTerminal("t1", termProjectId));

      // Exactly one connected window so the recompute has a real broadcast target
      // (rendererConnections.size = 1).
      parentPort.emit("message", {
        data: { type: "connect-port", windowId: 1 },
        ports: [createRendererPort()],
      });
      await flushMicrotasks();

      // Seed "background" so the final assertion can only pass if recompute
      // performed the row's expected (write-or-leave-alone) behavior.
      backpressure.setActivityTier("t1", "background");

      parentPort.emit("message", {
        type: "set-active-project",
        windowId: 1,
        projectId: activeProjectId,
      });
      await flushMicrotasks();

      expect(backpressure.getActivityTier("t1")).toBe(expectedTier);

      // The ActivityMonitor polling cadence is only pinned to 50ms when the
      // terminal was genuinely in scope for this recompute.
      const ptyManager = hostState.currentPtyManager as MiniEmitter & {
        setActivityMonitorTier: TestMock;
      };
      if (expectedTier === "active") {
        expect(ptyManager.setActivityMonitorTier).toHaveBeenCalledWith("t1", "active", 50);
      } else {
        expect(ptyManager.setActivityMonitorTier).not.toHaveBeenCalledWith(
          "t1",
          "active",
          expect.anything()
        );
      }
    }
  );

  it("TIER_CHANGED_STREAM_IS_FIFO_ORDERED_ON_A_SINGLE_PORT", async () => {
    // The reconciliation push is posted on the SAME per-window MessagePort as
    // terminal data (pty-host.ts: `conn.port.postMessage` in recompute vs the
    // batcher's `receivedPort.postMessage` for data), so a tier-changed lands
    // FIFO-ordered ahead of any chunk on that port. This test pins the ordering
    // guarantee for the tier stream itself: a viewer window that owns no project
    // (windowProject === null) receives a reconciliation for t1 only on a
    // recompute that is actually scoped to t1's project (#10857) — a switch to
    // an unrelated project must produce NO reconciliation for t1 at all, and the
    // ones that do fire must arrive in exactly the order they happened, none
    // dropped, reordered, or collapsed. If recompute ever moved the post behind
    // an async/batched path, or scoped incorrectly, the stream would scramble
    // and the renderer's dedupe baseline would desync (the #9778 failure class).
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const viewer = createRendererPort();
    parentPort.emit("message", { data: { type: "connect-port", windowId: 1 }, ports: [viewer] });
    // Viewer owns no project → it is a consumer of t1's tier-changed whenever
    // t1's project is actually recomputed.
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: null });
    await flushMicrotasks();
    viewer.postMessage.mockClear();

    // Window 2 (no port needed — it only drives recomputes) switches between
    // t1's project and an unrelated one, twice each: only the project-1
    // switches are in scope for t1 and should produce a reconciliation; the
    // project-2 switches must be silent for t1.
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-1" });
    await flushMicrotasks();
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-2" });
    await flushMicrotasks();
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-1" });
    await flushMicrotasks();

    const tierSequence = viewer.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is { type: string; id: string; tier: string } =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).type === "tier-changed" &&
          (m as Record<string, unknown>).id === "t1"
      )
      .map((m) => m.tier);

    // Only the two project-1 (in-scope) switches reconcile t1 — the project-2
    // switch in between is correctly silent, none dropped, reordered, or
    // collapsed.
    expect(tierSequence).toEqual(["active", "active"]);
  });

  it("MULTI_WINDOW_CONNECT_DISCONNECT_SCOPES_ACTIVATION_TO_OWN_PROJECT (#10857)", async () => {
    // recomputeActivityTiers is scoped per-event to the project that just
    // became foreground. Two windows owning two different projects each
    // activate only their own project's terminal — the third-project terminal
    // (t-c), which no connected window owns, is never touched and stays at
    // whatever tier it already had. Disconnecting a window passes `null`
    // (a no-op, per the hard "never demote" constraint), so it never
    // re-backgrounds anything either.
    const parentPort = await loadHost();
    const backpressure = hostState.backpressureManagers[0];
    hostState.terminals.set("t-a", createTerminal("t-a", "project-a"));
    hostState.terminals.set("t-b", createTerminal("t-b", "project-b"));
    hostState.terminals.set("t-c", createTerminal("t-c", "project-c"));

    // Seed "background" so green assertions prove a genuine recompute write
    // (t-a, t-b) vs a genuine leave-alone (t-c).
    backpressure.setActivityTier("t-a", "background");
    backpressure.setActivityTier("t-b", "background");
    backpressure.setActivityTier("t-c", "background");

    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [createRendererPort()],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2 },
      ports: [createRendererPort()],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-a" });
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-b" });
    await flushMicrotasks();

    // Only the two owned terminals activate — the unowned third project (t-c)
    // is left untouched.
    expect(backpressure.getActivityTier("t-a")).toBe("active");
    expect(backpressure.getActivityTier("t-b")).toBe("active");
    expect(backpressure.getActivityTier("t-c")).toBe("background");

    // Drop window 1 → recompute re-runs scoped to `null`, a no-op; nothing
    // changes for any terminal.
    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();

    expect(backpressure.getActivityTier("t-a")).toBe("active");
    expect(backpressure.getActivityTier("t-b")).toBe("active");
    expect(backpressure.getActivityTier("t-c")).toBe("background");
  });

  it("RACE_FUZZER_TIER_QUIESCENCE_INVARIANT", async () => {
    // Fuzz the interleaving of connect-port and set-active-project across
    // macrotasks. connect-port never triggers a recompute while set-active-project
    // always does, so the two orders exercise different paths. Each iteration
    // drives a single window (set, assert, disconnect). recomputeActivityTiers
    // (#10857) is scoped to exactly the project that just became foreground: the
    // quiescence invariant is order-independent (connect-before-project and
    // project-before-connect settle to the same state) but project-DEPENDENT —
    // only the terminal matching the iteration's active project (if any) ends up
    // "active"; the other terminal is left at its seeded "background" tier. A
    // regression that resurrected the old global force-active (or scoped to the
    // wrong project) breaks this for some interleaving.
    const parentPort = await loadHost();
    const backpressure = hostState.backpressureManagers[0];
    hostState.terminals.set("t-a", createTerminal("t-a", "project-a"));
    hostState.terminals.set("t-b", createTerminal("t-b", "project-b"));

    const PROJECTS: Array<string | null> = ["project-a", "project-b", null];
    const ITERATIONS = 200;
    let lastActiveProject: string | null = null;

    for (let i = 0; i < ITERATIONS; i++) {
      const windowId = (i % 4) + 1;
      const activeProject = PROJECTS[i % PROJECTS.length];
      lastActiveProject = activeProject;
      const connectFirst = i % 2 === 0;
      const port = createRendererPort();

      // Seed "background" each iteration so a green assertion proves the
      // recompute genuinely wrote (matching terminal) or genuinely left alone
      // (non-matching terminal) rather than reading back a stale value.
      backpressure.setActivityTier("t-a", "background");
      backpressure.setActivityTier("t-b", "background");

      const connectOp = () =>
        parentPort.emit("message", { data: { type: "connect-port", windowId }, ports: [port] });
      const projectOp = () =>
        parentPort.emit("message", {
          type: "set-active-project",
          windowId,
          projectId: activeProject,
        });

      // Schedule the two operations on separate macrotasks in an order that
      // flips each iteration, so connect-before-project and project-before-connect
      // both get exercised.
      setTimeout(connectFirst ? connectOp : projectOp, 0);
      setTimeout(connectFirst ? projectOp : connectOp, 0);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();

      // Quiescence invariant: only the terminal matching this iteration's active
      // project (if any) is "active"; the other stays at its seeded tier.
      expect(backpressure.getActivityTier("t-a")).toBe(
        activeProject === "project-a" ? "active" : "background"
      );
      expect(backpressure.getActivityTier("t-b")).toBe(
        activeProject === "project-b" ? "active" : "background"
      );

      // Explicit disconnect forgets this window's project + connection before the
      // next interleaving.
      parentPort.emit("message", { type: "disconnect-port", windowId });
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
    }

    // With every window disconnected, the tiers reflect only the last
    // iteration's recompute — disconnect itself never changes anything.
    expect(backpressure.getActivityTier("t-a")).toBe(
      lastActiveProject === "project-a" ? "active" : "background"
    );
    expect(backpressure.getActivityTier("t-b")).toBe(
      lastActiveProject === "project-b" ? "active" : "background"
    );
  });

  // Helper: terminal-status messages posted directly on a renderer MessagePort.
  function portStatusMessages(port: MockRendererPort): Array<Record<string, unknown>> {
    return port.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is Record<string, unknown> =>
          typeof m === "object" && m !== null && (m as { type?: string }).type === "terminal-status"
      );
  }

  it("FAN_OUT_SATURATED_WINDOW_GETS_DATA_LOSS_PULSE", async () => {
    // The #9891 core: with two windows fanning out the same terminal, one
    // window's batcher accepts the chunk (visualWritten flips true, suppressing
    // the shared IPC fallback) while the other's is saturated. The starved
    // window must receive a per-port data-loss pulse — not a broadcast, which
    // would falsely flag the window that received its data — and the global
    // drop counter must account exactly the dropped chunk.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    // No active project on either window → windowProjectMap empty → both windows
    // are fan-out targets. batchers are created per connect-port in order.
    const batcherA = hostState.batchers[0];
    const batcherB = hostState.batchers[1];
    batcherA.write.mockReturnValue(true); // window A accepts
    batcherB.write.mockReturnValue(false); // window B saturated

    portA.postMessage.mockClear();
    portB.postMessage.mockClear();
    parentPort.postMessage.mockClear();

    const payload = "a".repeat(40);
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", payload);
    await flushMicrotasks();

    // Starved window B gets exactly one data-loss pulse on its own port.
    const statusB = portStatusMessages(portB);
    expect(statusB).toHaveLength(1);
    expect(statusB[0]).toMatchObject({
      type: "terminal-status",
      id: "t1",
      status: "data-loss",
      droppedBytes: payload.length,
    });
    expect(typeof statusB[0].timestamp).toBe("number");

    // Window A received its data on its own port — it must NOT be told of a loss.
    expect(portStatusMessages(portA)).toHaveLength(0);

    // The IPC broadcast path must NOT emit a data-loss for this chunk — that
    // would falsely reach window A (and every other window).
    const ipcDataLoss = terminalStatusPayloads(parentPort).filter((p) => p.status === "data-loss");
    expect(ipcDataLoss).toHaveLength(0);

    // The global drop counter accounts exactly the starved window's chunk once.
    const drops = hostState.resourceGovernorDeps?.getDropSnapshot();
    expect(drops).toEqual({ droppedBytesDelta: payload.length, dataLossCountDelta: 1 });
  });

  it("FAN_OUT_DATA_LOSS_USES_UTF8_BYTE_COUNT", async () => {
    // The dropped-byte accounting must report UTF-8 bytes, not JS string length,
    // or non-ASCII output (CJK, emoji) silently mis-reports the gap size.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    hostState.batchers[1].write.mockReturnValue(false);
    portB.postMessage.mockClear();

    const payload = "⚠".repeat(10); // 10 chars, 30 UTF-8 bytes
    expect(payload.length).toBe(10);
    expect(Buffer.byteLength(payload, "utf8")).toBe(30);

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", payload);
    await flushMicrotasks();

    const statusB = portStatusMessages(portB);
    expect(statusB).toHaveLength(1);
    expect(statusB[0].droppedBytes).toBe(30);
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 30,
      dataLossCountDelta: 1,
    });
  });

  it("FAN_OUT_ALL_SATURATED_FALLS_THROUGH_TO_IPC_WITHOUT_PULSE", async () => {
    // When EVERY window's batcher rejects, visualWritten stays false and the
    // shared IPC fallback broadcasts the chunk to all windows (the renderer's
    // onData listens on both the port and IPC). Nothing is lost, so no per-port
    // data-loss pulse must fire — the regression would double-signal a loss that
    // didn't happen.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    // Both batchers reject (mock default is false) — leave them as-is.
    portA.postMessage.mockClear();
    portB.postMessage.mockClear();
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(25));
    await flushMicrotasks();

    // IPC fallback delivered the chunk (queue not at capacity by default).
    expect(dataPayloads(parentPort)).toHaveLength(1);
    // No window was starved, so no data-loss pulse on either port and no drop.
    expect(portStatusMessages(portA)).toHaveLength(0);
    expect(portStatusMessages(portB)).toHaveLength(0);
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 0,
      dataLossCountDelta: 0,
    });
  });

  it("FAN_OUT_SATURATED_PORT_THROWS_ON_STATUS_POSTMESSAGE", async () => {
    // A starved window whose port throws on postMessage (closing mid-iteration)
    // must not break the fan-out: the accepting window keeps its data and the
    // drop is still accounted. Mirrors the tier-changed closing-port tolerance.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portA = createRendererPort();
    const portThrowing = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2 },
      ports: [portThrowing],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    hostState.batchers[1].write.mockReturnValue(false);
    portThrowing.postMessage.mockImplementation(() => {
      throw new Error("port closing");
    });

    expect(() =>
      (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(15))
    ).not.toThrow();
    await flushMicrotasks();

    // The drop is still accounted even though the pulse delivery threw.
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 15,
      dataLossCountDelta: 1,
    });
  });

  it("FAN_OUT_THREE_WINDOWS_TWO_SATURATED_EACH_GET_A_PULSE", async () => {
    // With three windows fanning out, one accepting and two saturated, BOTH
    // starved windows must each get exactly one pulse — a regression that only
    // pulsed the first saturated connection would silently strand the rest.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    const portC = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { data: { type: "connect-port", windowId: 3 }, ports: [portC] });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true); // A accepts
    hostState.batchers[1].write.mockReturnValue(false); // B saturated
    hostState.batchers[2].write.mockReturnValue(false); // C saturated
    portA.postMessage.mockClear();
    portB.postMessage.mockClear();
    portC.postMessage.mockClear();

    const payload = "a".repeat(20);
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", payload);
    await flushMicrotasks();

    expect(portStatusMessages(portA)).toHaveLength(0);
    expect(portStatusMessages(portB)).toHaveLength(1);
    expect(portStatusMessages(portC)).toHaveLength(1);
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: payload.length * 2,
      dataLossCountDelta: 2,
    });
  });

  it("FAN_OUT_SATURATED_BEFORE_ACCEPTED_STILL_PULSES", async () => {
    // The pulse decision is post-loop, so it must not depend on whether the
    // saturated window is iterated before or after the accepting one. Here the
    // first-connected window is saturated and the second accepts.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portSaturated = createRendererPort();
    const portAccepting = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1 },
      ports: [portSaturated],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2 },
      ports: [portAccepting],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(false); // first window saturated
    hostState.batchers[1].write.mockReturnValue(true); // second window accepts
    portSaturated.postMessage.mockClear();
    portAccepting.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(12));
    await flushMicrotasks();

    expect(portStatusMessages(portSaturated)).toHaveLength(1);
    expect(portStatusMessages(portAccepting)).toHaveLength(0);
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 12,
      dataLossCountDelta: 1,
    });
  });

  it("FAN_OUT_IPC_MIRRORED_TERMINAL_GETS_PULSE", async () => {
    // The IPC data mirror is Main-process-only ("data-mirror" is never
    // re-broadcast to renderers), so a saturated window genuinely loses the
    // chunk and must get the same per-port data-loss pulse as any terminal.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const portA = createRendererPort();
    const portB = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [portA],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2, holderWebContentsId: 102 },
      ports: [portB],
    });
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    parentPort.emit("message", { type: "set-ipc-data-mirror", id: "t1", enabled: true });
    await flushMicrotasks();

    hostState.batchers[0].write.mockReturnValue(true);
    hostState.batchers[1].write.mockReturnValue(false);
    portA.postMessage.mockClear();
    portB.postMessage.mockClear();
    parentPort.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(18));
    await flushMicrotasks();

    // The starved window gets its pulse and the drop is accounted.
    expect(portStatusMessages(portB)).toHaveLength(1);
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 18,
      dataLossCountDelta: 1,
    });
    // The Main-side mirror still fired, but no renderer-bound "data" event did.
    expect(dataPayloads(parentPort, "data-mirror")).toHaveLength(1);
    expect(dataPayloads(parentPort)).toHaveLength(0);
  });

  it("FAN_OUT_PULSE_RESPECTS_PROJECT_FILTER", async () => {
    // Only windows that own (or globally view) the terminal's project are fan-out
    // targets, so only a saturated TARGET window may get a pulse — a project-
    // filtered window is never a target and must never be pulsed.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));

    const portOwner = createRendererPort(); // window 1 → project-1 (target, saturated)
    const portViewer = createRendererPort(); // window 2 → project-1 (target, accepts)
    const portForeign = createRendererPort(); // window 3 → project-2 (filtered out)
    parentPort.emit("message", { data: { type: "connect-port", windowId: 1 }, ports: [portOwner] });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 2 },
      ports: [portViewer],
    });
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 3 },
      ports: [portForeign],
    });
    parentPort.emit("message", { type: "set-active-project", windowId: 1, projectId: "project-1" });
    parentPort.emit("message", { type: "set-active-project", windowId: 2, projectId: "project-1" });
    parentPort.emit("message", { type: "set-active-project", windowId: 3, projectId: "project-2" });
    parentPort.emit("message", { type: "spawn", id: "t1", options: { projectId: "project-1" } });
    await flushMicrotasks();

    // batchers[0]=window1 (owner), [1]=window2 (viewer), [2]=window3 (foreign).
    hostState.batchers[0].write.mockReturnValue(false); // owner saturated
    hostState.batchers[1].write.mockReturnValue(true); // viewer accepts
    portOwner.postMessage.mockClear();
    portViewer.postMessage.mockClear();
    portForeign.postMessage.mockClear();

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(22));
    await flushMicrotasks();

    expect(portStatusMessages(portOwner)).toHaveLength(1); // saturated target → pulse
    expect(portStatusMessages(portViewer)).toHaveLength(0); // accepted → no pulse
    expect(portStatusMessages(portForeign)).toHaveLength(0); // filtered out → never a target
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 22,
      dataLossCountDelta: 1,
    });
  });

  // Helper: flow-control snapshots sent to Main (diagnostics pull).
  function flowControlSnapshots(parentPort: MockParentPort): Array<Record<string, unknown>> {
    return parentPort.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (m: unknown): m is Record<string, unknown> =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string }).type === "flow-control-snapshot"
      );
  }

  it("DISCONNECT_ACCOUNTS_BATCHER_PENDING_AS_DROPPED", async () => {
    // Bytes batched for a closing port die with it — dispose() discards them
    // silently, so disconnectWindow must account them as data loss first.
    // Before this accounting, a port-replace mid-flood erased up to a full
    // batch window per terminal from the drop ledger.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    await flushMicrotasks();

    const batcher = hostState.batchers[0];
    batcher.pendingSnapshot = [
      { id: "t1", bytes: 120 },
      { id: "t2", bytes: 40 },
    ];

    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();

    expect(batcher.dispose).toHaveBeenCalledTimes(1);
    expect(hostState.resourceGovernorDeps?.getDropSnapshot()).toEqual({
      droppedBytesDelta: 160,
      dataLossCountDelta: 2,
    });
  });

  it("DISCONNECT_HANDS_THE_HOST_THE_QUERIES_IN_UNSENT_BYTES", async () => {
    // The view a batched chunk was granted to never parses it once the port
    // closes, so the host answers the queries in it (#18367).
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1", "project-1"));
    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    await flushMicrotasks();

    hostState.batchers[0].pendingSnapshot = [
      { id: "t1", bytes: 120, answered: [380, 420, 450, 500] },
      { id: "t2", bytes: 40 },
    ];
    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();

    // What was posted stays the view's: it parses what reached it.
    const manager = hostState.currentPtyManager as unknown as {
      settleReplies: TestMock;
      settleReplyOwner: TestMock;
    };
    const owner = manager.settleReplyOwner.mock.calls[0]?.[0];
    expect(typeof owner).toBe("number");
    expect(manager.settleReplies.mock.calls).toEqual([["t1", owner, [], [380, 420, 450, 500]]]);
    expect(manager.settleReplyOwner.mock.calls).toEqual([[owner]]);
  });

  describe("a view that dies holding a port (#18367)", () => {
    type ReplyManager = {
      settleReplies: TestMock;
      settleReplyOwner: TestMock;
      returnReplyOwner: TestMock;
    };
    const manager = () => hostState.currentPtyManager as unknown as ReplyManager;

    async function connect(
      parentPort: Awaited<ReturnType<typeof loadHost>>,
      windowId: number,
      holderWebContentsId: number
    ): Promise<MockRendererPort> {
      const port = createRendererPort();
      parentPort.emit("message", {
        data: { type: "connect-port", windowId, holderWebContentsId },
        ports: [port],
      });
      await flushMicrotasks();
      return port;
    }

    it("RENDERER_GONE_HANDS_THE_HOST_EVERYTHING_ITS_HOLDER_HELD", async () => {
      // A dead renderer parses nothing it was posted, so the host answers it
      // all, released together so the replies keep their order.
      const parentPort = await loadHost();
      const port = await connect(parentPort, 9, 101);
      await connect(parentPort, 4, 202);
      hostState.batchers[0].pendingSnapshot = [{ id: "t1", bytes: 40, answered: [380, 420] }];

      parentPort.emit("message", { type: "renderer-gone", windowId: 9, webContentsId: 101 });
      await flushMicrotasks();
      parentPort.emit("message", { type: "disconnect-port", windowId: 4 });
      await flushMicrotasks();

      const returned = manager().returnReplyOwner.mock.calls;
      const settled = manager().settleReplyOwner.mock.calls;
      expect(returned).toHaveLength(1);
      expect(settled).toHaveLength(1);
      // Each port's own ledger name, not its window's.
      expect(settled[0]![0]).toBe(returned[0]![0] + 1);
      expect(returned[0]![0]).not.toBe(9);
      expect(manager().settleReplies).not.toHaveBeenCalled();
      expect(hostState.batchers[0].dispose).toHaveBeenCalledTimes(1);
      expect(port.close).toHaveBeenCalledTimes(1);
    });

    it("RENDERER_GONE_OF_ANOTHER_VIEW_LEAVES_THE_PORT_ALONE", async () => {
      const parentPort = await loadHost();
      await connect(parentPort, 9, 101);

      parentPort.emit("message", { type: "renderer-gone", windowId: 9, webContentsId: 303 });
      await flushMicrotasks();

      expect(manager().returnReplyOwner).not.toHaveBeenCalled();
      expect(manager().settleReplyOwner).not.toHaveBeenCalled();
      expect(hostState.batchers[0].dispose).not.toHaveBeenCalled();
    });

    it("A_CLOSED_PORT_IS_RETURNED_WHEN_ITS_VIEW_TURNS_OUT_TO_HAVE_DIED", async () => {
      const parentPort = await loadHost();
      const port = await connect(parentPort, 9, 101);
      hostState.batchers[0].pendingSnapshot = [{ id: "t1", bytes: 40, answered: [380, 420] }];

      port.emit("close");
      // What never reached the view is the host's at once; what was posted waits.
      const owner = manager().settleReplies.mock.calls[0]?.[1];
      expect(manager().settleReplies.mock.calls).toEqual([["t1", owner, [], [380, 420]]]);
      expect(manager().settleReplyOwner).not.toHaveBeenCalled();

      parentPort.emit("message", { type: "renderer-gone", windowId: 9, webContentsId: 303 });
      await flushMicrotasks();
      expect(manager().returnReplyOwner).not.toHaveBeenCalled();

      parentPort.emit("message", { type: "renderer-gone", windowId: 9, webContentsId: 101 });
      await flushMicrotasks();
      expect(manager().returnReplyOwner.mock.calls).toEqual([[owner]]);
      expect(manager().settleReplyOwner).not.toHaveBeenCalled();
    });

    it("A_REMOTE_ENDPOINTS_CLOSED_PORT_SETTLES_AT_ONCE", async () => {
      // No renderer to hear from: its bridge settled what it posted as it posted it.
      const parentPort = await loadHost();
      const port = await connect(parentPort, -3, -3);

      port.emit("close");

      expect(manager().settleReplyOwner).toHaveBeenCalledTimes(1);
    });

    it("A_CLOSED_PORT_STAYS_ITS_VIEWS_WHEN_THE_VIEW_CONNECTS_AGAIN", async () => {
      const parentPort = await loadHost();
      const port = await connect(parentPort, 9, 101);
      hostState.batchers[0].pendingSnapshot = [{ id: "t1", bytes: 40, answered: [380, 420] }];
      port.emit("close");

      await connect(parentPort, 9, 101);

      const owner = manager().settleReplyOwner.mock.calls[0]?.[0];
      expect(typeof owner).toBe("number");
      // What never reached it is the host's; what was posted stays the view's.
      expect(manager().settleReplies.mock.calls).toEqual([["t1", owner, [], [380, 420]]]);
      expect(manager().settleReplyOwner.mock.calls).toEqual([[owner]]);
      expect(manager().settleReplies.mock.invocationCallOrder[0]).toBeLessThan(
        manager().settleReplyOwner.mock.invocationCallOrder[0]!
      );
      expect(manager().returnReplyOwner).not.toHaveBeenCalled();

      // Word of a crash after that names a port the host no longer holds.
      parentPort.emit("message", { type: "renderer-gone", windowId: 9, webContentsId: 101 });
      await flushMicrotasks();
      expect(manager().returnReplyOwner).toHaveBeenCalledTimes(1);
      expect(manager().returnReplyOwner.mock.calls[0]![0]).not.toBe(owner);
    });
  });

  it("DISCONNECT_CLEARS_WINDOW_PAUSE_SOURCE_TRACKING", async () => {
    // The pre-fix ordering called resumeAll() (which clears the manager's
    // pause map) BEFORE iterating getPausedTerminalIds() — a live iterator
    // over that same map — so the removePauseSource loop visited nothing and
    // the window's pause-source entries leaked: the pause-duration gauge kept
    // reporting heldDurationMs for a window that no longer existed.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    await flushMicrotasks();

    // Window 1's port queue pauses t1 — the pause-start rides the funnel and
    // registers source "port-1" in the host's tracking map.
    hostState.portQueueManagers[0].markPaused("t1");
    expect(hostState.resourceGovernorDeps?.getPausedDurationsSnapshot()).toEqual([
      expect.objectContaining({ terminalId: "t1" }),
    ]);

    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();

    expect(hostState.resourceGovernorDeps?.getPausedDurationsSnapshot()).toEqual([]);
  });

  it("DISCONNECT_PRESERVES_OTHER_SOURCE_PAUSE_TRACKING", async () => {
    // Multi-source attribution: a terminal paused by BOTH this window's port
    // queue AND the IPC queue must keep its held-duration tracking when just
    // the window disconnects — only the "port-1" source is removed.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });

    const port = createRendererPort();
    parentPort.emit("message", {
      data: { type: "connect-port", windowId: 1, holderWebContentsId: 101 },
      ports: [port],
    });
    await flushMicrotasks();

    hostState.portQueueManagers[0].markPaused("t1");
    // The IPC queue also pauses t1 (source "ipc" via its own funnel wiring).
    hostState.ipcQueueManagers[0].deps?.emitReliabilityMetric?.({
      terminalId: "t1",
      metricType: "pause-start",
      timestamp: Date.now(),
    });

    parentPort.emit("message", { type: "disconnect-port", windowId: 1 });
    await flushMicrotasks();

    // The IPC hold keeps t1 in the tracking map after the window is gone.
    expect(hostState.resourceGovernorDeps?.getPausedDurationsSnapshot()).toEqual([
      expect.objectContaining({ terminalId: "t1" }),
    ]);
  });

  it("FLOW_SNAPSHOT_REPORTS_PER_TERMINAL_DROP_TALLY", async () => {
    // Two IPC-cap drops on the same terminal must surface as a cumulative
    // per-terminal tally in the flow-control snapshot — the streaming
    // data-loss gauge only carries process-wide deltas, so without the tally
    // a support bundle can't tell WHOSE scrollback has the gap.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.isAtCapacity.mockReturnValue(true);
    ipcQueue.getUtilization.mockReturnValue(100);

    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(50));
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "b".repeat(30));
    await flushMicrotasks();

    parentPort.postMessage.mockClear();
    parentPort.emit("message", { type: "get-flow-control-snapshot", requestId: "req-drop" });
    await flushMicrotasks();

    const snapshots = flowControlSnapshots(parentPort);
    expect(snapshots).toHaveLength(1);
    const terminals = (snapshots[0].snapshot as { terminals: Array<Record<string, unknown>> })
      .terminals;
    const t1 = terminals.find((t) => t.terminalId === "t1");
    expect(t1).toMatchObject({ droppedBytes: 80, dropCount: 2 });
    expect(typeof t1?.lastDropAt).toBe("number");
  });

  it("EXIT_CLEARS_DROP_TALLY", async () => {
    // The tally entry dies with the terminal so the bounded map can't grow
    // across long sessions and the snapshot only reports live terminals.
    const parentPort = await loadHost();
    hostState.terminals.set("t1", createTerminal("t1"));
    parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
    await flushMicrotasks();

    const ipcQueue = hostState.ipcQueueManagers[0];
    ipcQueue.isAtCapacity.mockReturnValue(true);
    ipcQueue.getUtilization.mockReturnValue(100);
    (hostState.currentPtyManager as MiniEmitter).emit("data", "t1", "a".repeat(50));
    await flushMicrotasks();

    (hostState.currentPtyManager as MiniEmitter).emit("exit", "t1", 0);
    await flushMicrotasks();

    parentPort.postMessage.mockClear();
    parentPort.emit("message", { type: "get-flow-control-snapshot", requestId: "req-exit" });
    await flushMicrotasks();

    const snapshots = flowControlSnapshots(parentPort);
    const terminals = (snapshots[0].snapshot as { terminals: Array<Record<string, unknown>> })
      .terminals;
    expect(terminals.find((t) => t.terminalId === "t1" && (t.droppedBytes as number) > 0)).toBe(
      undefined
    );
  });

  it("EXIT_RELAYS_SESSION_PRESERVING_MARK", async () => {
    // Main keeps a pane in the layout only when the host says a
    // session-preserving teardown ended it (#13841).
    const parentPort = await loadHost();
    const manager = hostState.currentPtyManager as MiniEmitter;

    manager.emit("exit", "slept", 0, 15, 3, true);
    manager.emit("exit", "typed-exit", 0, undefined, 4);
    await flushMicrotasks();

    const exits = parentPort.postMessage.mock.calls
      .map((c: unknown[]) => c[0])
      .filter((m: unknown) => (m as { type?: string } | null)?.type === "exit");
    expect(exits).toEqual([
      {
        type: "exit",
        id: "slept",
        exitCode: 0,
        signal: 15,
        launchGeneration: 3,
        preserveSession: true,
      },
      { type: "exit", id: "typed-exit", exitCode: 0, signal: undefined, launchGeneration: 4 },
    ]);
  });

  it("EXIT_RELAYS_PRESERVED_ENTRY_AND_ITS_REMOVAL", async () => {
    // Main keeps routing to a shard while it holds a preserved entry, and
    // lets the shard go once the host says the entry is gone (#16811).
    const parentPort = await loadHost();
    const manager = hostState.currentPtyManager as MiniEmitter;

    manager.emit("exit", "kept", 0, undefined, 5, undefined, 1_000, true);
    manager.emit("exit", "dropped", 0, undefined, 6, undefined, 2_000, false);
    manager.emit("terminal-removed", "kept");
    await flushMicrotasks();

    const relayed = parentPort.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string } | null)
      .filter((m) => m?.type === "exit" || m?.type === "terminal-removed");
    expect(relayed).toStrictEqual([
      {
        type: "exit",
        id: "kept",
        exitCode: 0,
        signal: undefined,
        launchGeneration: 5,
        spawnedAt: 1_000,
        preserved: true,
      },
      {
        type: "exit",
        id: "dropped",
        exitCode: 0,
        signal: undefined,
        launchGeneration: 6,
        spawnedAt: 2_000,
      },
      { type: "terminal-removed", id: "kept" },
    ]);
  });

  describe("graceful capture (#12432)", () => {
    type CaptureHost = {
      open(id: string): { shouldDiscard(data: string): boolean; close(): void } | null;
    };

    async function openCapture() {
      const parentPort = await loadHost();
      const terminal = createTerminal("t1");
      hostState.terminals.set("t1", terminal);
      parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
      await flushMicrotasks();
      const coordinator = hostState.coordinators[hostState.coordinators.length - 1]!;
      const manager = hostState.currentPtyManager as MiniEmitter & {
        setGracefulCaptureHost: TestMock;
      };
      expect(manager.setGracefulCaptureHost).toHaveBeenCalledTimes(1);
      const host = manager.setGracefulCaptureHost.mock.calls[0]![0] as CaptureHost;
      const lease = host.open("t1");
      if (!lease) throw new Error("expected a capture window");
      parentPort.postMessage.mockClear();
      return { parentPort, terminal, coordinator, manager, host, lease };
    }

    function dataLossPulses(parentPort: MockParentPort) {
      return terminalStatusPayloads(parentPort).filter((p) => p.status === "data-loss");
    }

    it("opens and closes capture on the terminal's own coordinator", async () => {
      const { coordinator, host, lease } = await openCapture();
      expect(coordinator.enterCaptureMode).toHaveBeenCalledTimes(1);
      expect(coordinator.isCapturing).toBe(true);
      expect(host.open("t1")).toBeNull();

      lease.close();
      expect(coordinator.exitCaptureMode).toHaveBeenCalledTimes(1);
      expect(coordinator.isCapturing).toBe(false);
    });

    it("opens nothing for a terminal the host does not know", async () => {
      const { host } = await openCapture();
      expect(host.open("ghost")).toBeNull();
    });

    it("discards only while a hold is recorded, and marks a survivor's gap once", async () => {
      const { parentPort, coordinator, lease } = await openCapture();

      expect(lease.shouldDiscard("kept")).toBe(false);
      coordinator.pause("ipc-queue");
      expect(lease.shouldDiscard("⚠".repeat(10))).toBe(true);
      expect(lease.shouldDiscard("a".repeat(20))).toBe(true);
      expect(dataLossPulses(parentPort)).toEqual([]);

      lease.close();
      lease.close();
      await flushMicrotasks();

      const pulses = dataLossPulses(parentPort);
      expect(pulses).toHaveLength(1);
      expect(pulses[0]).toMatchObject({ type: "terminal-status", id: "t1", droppedBytes: 50 });
      expect(lease.shouldDiscard("after")).toBe(false);
    });

    it("marks no gap on a terminal that was killed", async () => {
      const { parentPort, terminal, coordinator, lease } = await openCapture();
      coordinator.pause("resource-governor");
      lease.shouldDiscard("held");
      terminal.wasKilled = true;

      lease.close();
      await flushMicrotasks();

      expect(dataLossPulses(parentPort)).toEqual([]);
    });

    it("retires the window when the terminal exits first", async () => {
      const { parentPort, terminal, coordinator, manager, host, lease } = await openCapture();
      coordinator.pause("resource-governor");
      lease.shouldDiscard("held");

      manager.emit("exit", "t1", 0);
      await flushMicrotasks();
      expect(coordinator.exitCaptureMode).toHaveBeenCalledTimes(1);
      expect(dataLossPulses(parentPort)).toEqual([]);

      // A respawn at the same id starts without an exemption, and the old
      // teardown's late close has nothing left to end.
      parentPort.emit("message", { type: "spawn", id: "t1", options: {} });
      await flushMicrotasks();
      terminal.wasKilled = false;
      const successor = hostState.coordinators[hostState.coordinators.length - 1]!;
      expect(successor).not.toBe(coordinator);

      lease.close();
      await flushMicrotasks();
      expect(dataLossPulses(parentPort)).toEqual([]);
      expect(successor.enterCaptureMode).not.toHaveBeenCalled();
      expect(successor.exitCaptureMode).not.toHaveBeenCalled();

      successor.pause("resource-governor");
      expect(lease.shouldDiscard("fresh")).toBe(false);
      expect(host.open("t1")).not.toBeNull();
      expect(successor.enterCaptureMode).toHaveBeenCalledTimes(1);
    });
  });
});
