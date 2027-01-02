// eager-import-allow: reads pty config via store.get synchronously during client init
/**
 * PtyClient - Main process orchestrator for terminal management.
 *
 * @pattern Dependency Injection via main.ts (Pattern B)
 *
 * Acts as a drop-in replacement for PtyManager in the Main process. Forwards
 * all operations to the Pty Host (UtilityProcess) via IPC, keeping the Main
 * thread responsive.
 *
 * Fabric architecture: PtyClient is the router of the PTY fabric — a pool of
 * host shards ({@link PtyShard}), each a full pty-host UtilityProcess owning a
 * disjoint subset of terminals on its own event loop, heap, and resource
 * governor. With `DAINTREE_PTY_FABRIC` off (the default) there is exactly one
 * shard ("main") and behavior is byte-for-byte the legacy singleton host. With
 * the fabric on, each project gets its own shard: placement is per-project
 * (one project never spans shards), window MessagePorts route to the shard
 * owning the window's active project, and cross-shard invariants (memory
 * rollup, flow-control snapshots, host-throttle/memory-warning signals) are
 * aggregated here. PtyClient stays pure bookkeeping + port plumbing — terminal
 * bytes flow renderer↔shard directly over MessageChannelMain, never through
 * this class.
 *
 * Per-shard machinery (owned by each {@link PtyShard}):
 * - {@link PtyHostLifecycle} (`pty/PtyHostLifecycle.ts`) — UtilityProcess fork,
 *   exit handling, restart backoff, child-process-gone race, host log
 *   forwarding, and `readyPromise` lifecycle.
 * - {@link PtyHealthWatchdog} (`pty/PtyHealthWatchdog.ts`) — heartbeat watchdog,
 *   sleep/wake handshake, RTT observability.
 * - {@link RequestResponseBroker} — request/response correlation, per shard so
 *   a crashing shard rejects only its own pending requests.
 *
 * Shared routing plumbing:
 * - {@link routeHostEvent} (`pty/PtyEventRouter.ts`) — pure-function router for
 *   transport-level host events, invoked with per-shard deps.
 * - {@link bridgePtyEvent} (`pty/PtyEventsBridge.ts`) — domain event bridge to
 *   the internal event bus. Called first by the router.
 *
 * PtyClient itself owns the cross-shard business state (placement, terminal
 * ownership, pending spawns/kills, MessagePort routing, project context,
 * log-level overrides) and the public API.
 *
 * Why this pattern:
 * - Manages critical child processes (UtilityProcess) requiring explicit lifecycle control
 * - Constructor accepts configuration: must be instantiated with specific options
 * - Needs coordination with other services (MessagePort distribution, error handlers)
 * - Lifecycle tied to app lifecycle: created in main.ts, passed to IPC handlers
 *
 * When to use Pattern B:
 * - Service manages child processes, sockets, or system resources
 * - Service requires configuration at construction time
 * - Service needs explicit startup/shutdown coordination
 * - Multiple services need to interact (composition root in main.ts)
 */

import type { PromptInputProvenance } from "../../shared/utils/terminalInputProvenance.js";
import type { MessagePortMain } from "electron";
import { EventEmitter } from "events";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { createLogger, ingestHostLogEvent, isValidLogOverrideLevel } from "../utils/logger.js";
import {
  describeWindowsTreeKillProblem,
  killWindowsProcessTrees,
  type WindowsTreeKillTarget,
} from "../utils/windowsTreeKill.js";
import {
  installWindowsTreeKillNotice,
  reportWindowsTreeKillUnavailable,
} from "./windowsTreeKillNotice.js";
import { store } from "../store.js";
import { getPluginAgentRegistry } from "../../shared/config/pluginAgentRegistry.js";
import { isHostThrowawayWorkspaceId } from "../../shared/config/hostThrowaway.js";
import { getPluginProcessToolRegistry } from "../../shared/config/pluginProcessToolRegistry.js";

const logger = createLogger("main:PtyClient");
const logInfo = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.info(msg, ctx) : logger.info(msg);
const logWarn = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.warn(msg, ctx) : logger.warn(msg);
import { getTrashedPidTracker } from "./TrashedPidTracker.js";
import { terminalCrashReapService } from "./TerminalCrashReapService.js";
import { getLifecycleLedger, ledgerFactsFromSpawnOptions } from "./pty/lifecycleLedger.js";
import { BrokerError } from "./rpc/index.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import { routeHostEvent, type PtyEventRouterDeps } from "./pty/PtyEventRouter.js";
import { bridgePtyEvent } from "./pty/PtyEventsBridge.js";
import type { TerminalLaunchAttribution } from "./pty/TerminalLifecycleObserver.js";
import { sendPtyHostRpc } from "./pty/PtyHostRpcFacade.js";
import { RecentTerminalExits } from "./pty/RecentTerminalExits.js";
import { mergeFlowControlSnapshots, mergeMemoryRollups } from "./pty/rollupMerge.js";
import { HostSignalAggregator, type HostMemoryWarningPayload } from "./pty/HostSignalAggregator.js";
import { HostMemoryPauseTracker } from "./pty/HostMemoryPauseTracker.js";
import { ShardPlacementRouter } from "./pty/ShardPlacementRouter.js";
import { ShardRecoveryCoordinator } from "./pty/ShardRecoveryCoordinator.js";
import {
  isTerminalInputObserved,
  onTerminalInputDemand,
  ownedInputWriter,
  publishTerminalInput,
} from "./pty/terminalInputFeed.js";
import type { TerminalInputWriter } from "../../shared/types/terminalInputWriter.js";
import { PtyShard } from "./pty/PtyShard.js";
import {
  DEFAULT_SHARD_KEY,
  PTY_SHARD_IDLE_LINGER_MS,
  isPtyFabricEnabled,
  maxProjectShards,
  shardHeapBudgetMb,
  shardServiceName,
} from "./pty/fabricConfig.js";
import type { PtyHealthWatchdog } from "./pty/PtyHealthWatchdog.js";
import type { PtyHostLifecycle } from "./pty/PtyHostLifecycle.js";
import type {
  PtyHostEvent,
  PtyHostSpawnOptions,
  PluginPtyHostSpawnOptions,
  PtyHostActivityTier,
  SpawnResult,
  FlowControlSnapshot,
  HostMemoryPauseSnapshot,
  HostThrottlePayload,
  MemoryRollup,
  GracefulKillResult,
  EndTrashGraceStatus,
  AgentSessionCaptureFinishResult,
  PtyHostWorkerGovernanceSnapshot,
  TrimStateResult,
  TrimStateScope,
  TrimStateSummary,
  TerminalSubmitGuard,
  PtyHostDriveLease,
  FirstPromptCandidate,
  OwnedTypedInput,
  PtyHostTerminalStatusFields,
} from "../../shared/types/pty-host.js";
import type {
  ClosedProcessKillResult,
  ClosedProcessKillTarget,
  HostProcessInventory,
} from "../../shared/types/processes.js";
import type { TerminalSnapshot } from "./PtyManager.js";
import type { AgentStateChangeTrigger } from "../types/index.js";
import type { AgentState, AgentId, ApprovalKind, WaitingReason } from "../../shared/types/agent.js";
import type {
  PanelKind,
  PanelTitleMode,
  ScheduledRunRef,
  TerminalFirstPrompt,
} from "../../shared/types/panel.js";
import type { ResourceProfile } from "../../shared/types/resourceProfile.js";
import type { PowerPolicyLevel } from "../../shared/types/powerPolicy.js";
import type {
  SerializeReadOptions,
  SerializedTerminalSnapshot,
} from "../../shared/types/terminal.js";
import type { BuiltInAgentId } from "../../shared/config/agentIds.js";
import type { TerminalSubmissionRecord } from "../../shared/types/terminalSubmission.js";
import type { CodexLimitAnswer, CodexLimitQuery } from "../../shared/types/codexLimitReset.js";
import type {
  CodexLimitContinueResult,
  CodexLimitStopRef,
} from "../../shared/types/codexLimitContinuation.js";
import { terminalAnswerOf, type TerminalAnswer } from "../../shared/utils/terminalSubmission.js";
import type { TerminalHandback } from "../../shared/types/handback.js";
import type { UpdateInstalledObservation } from "../../shared/types/ipc/agent.js";
import { withoutHandbackInstruction } from "../../shared/utils/handback.js";
import { buildFirstPrompt, sanitizeFirstPrompt } from "../../shared/utils/firstPrompt.js";
import { isAgentLaunchHeld } from "./agentUpdateHold.js";
import { isCheckoutPendingProject } from "./projectClone/checkoutGate.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface TerminalInfoResponse {
  id: string;
  projectId?: string;
  /** Placed in no project on purpose (#17926), as its spawn said. */
  unplaced?: true;
  kind?: PanelKind;
  launchAgentId?: AgentId;
  /** This PTY backs the Daintree Assistant overlay, not a grid pane. */
  isAssistantTerminal?: boolean;
  title?: string;
  /** Title ownership rung mirrored from the pty-host record. */
  titleMode?: PanelTitleMode;
  cwd: string;
  worktreeId?: string;
  /** Live PTY grid, read off the node-pty handle when the query was served. */
  ptyCols?: number;
  ptyRows?: number;
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  /** When the pane last showed a usage-limit banner, until its agent works again (#16136). */
  usageLimitObservedAt?: number;
  /** Its agent run hasn't been observed waiting at its prompt or a question yet (#18014). */
  promptUnseen?: true;
  /** Working, with a menu over its turn that would take a typed line (#18167). */
  workingDialogVisible?: true;
  /** Last visible-content change, ignoring spinner and timer redraws (#12428). */
  lastOutputChangeAt?: number;
  lastInputTime?: number;
  /** Last input that could have put text in the composer, ignoring xterm's own reports (#12491). */
  lastTypedInputAt?: number;
  /** The last of that input written for an assistant, and whose (#16094). */
  lastOwnedInput?: OwnedTypedInput;
  /** The last of that input anyone but `lastOwnedInput`'s owner wrote: all of it while none is owned. */
  lastForeignInputAt?: number;
  /** The last input the agent could have taken as a prompt written for an assistant, and whose (#16187). */
  lastOwnedPromptInput?: OwnedTypedInput;
  /** The last of that input anyone but `lastOwnedPromptInput`'s owner wrote. */
  lastForeignPromptInputAt?: number;
  /** The same two, leaving out prompts an assistant had held for the agent (#18554). */
  unheldPromptInput?: PromptInputProvenance;
  lastOutputTime?: number;
  /** A submission is queued or still being written; absent from older hosts. */
  hasPendingSubmission?: boolean;
  /**
   * Since when a mirror has read every byte of this terminal's output, so its
   * agent state and visible-change stamp cover that span. Absent while nothing
   * reads it (no analysis worker left, reads paused) and from older hosts.
   */
  outputObservedSince?: number;
  spawnedAt: number;
  isTrashed?: boolean;
  trashExpiresAt?: number;
  activityTier?: "active" | "background";
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /**
   * The process has exited. Narrower than `!hasPty`, which also folds in a kill
   * still waiting on its exit — the host's project stats count those.
   */
  isExited?: boolean;
  /** Its agent is being quit: the PTY still runs, but nothing new should land in it. */
  isClosing?: boolean;
  agentSessionId?: string;
  /** The Claude store the launch env names; absent when it can't be resolved (#16269). */
  claudeConfigDir?: string;
  /** The Codex home the launch env names; absent when it can't be resolved (#17318). */
  codexHome?: string;
  agentLaunchFlags?: string[];
  agentModelId?: string;
  /** The scheduled run this terminal was launched for (#15977). */
  scheduledRun?: ScheduledRunRef;
  /** Last non-useless OSC title observed from the agent — preferred over `title` for resume-record labels. */
  lastObservedTitle?: string;
  agentPresetId?: string;
  agentPresetColor?: string;
  originalAgentPresetId?: string;
  agentAccountId?: string;
  /** The folder that account's launch env named, set only beside `agentAccountId` (#18598). */
  agentAccountDir?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  fallbackChainIndex?: number;
  /** Set once on first runtime agent detection; never cleared. Sticky across agent exit/re-enter within session. */
  everDetectedAgent?: boolean;
  /**
   * Observed count of new agent sessions taking over this PTY after a prior
   * one exited (#12535). Absent means the surface could not observe it; zero
   * means none was observed. Reset with the record when the PTY is replaced.
   */
  agentIncarnation?: number;
  /**
   * Claude Code's "Update installed" footer as this pane's run showed it
   * (#17905). Absent when not seen, or once that run ended.
   */
  updateInstalled?: UpdateInstalledObservation;
  /** Lifecycle-ledger generation of the record that answered. */
  launchGeneration?: number;
  /** Runtime-detected agent identity (cleared when the agent exits). */
  detectedAgentId?: AgentId;
  /** Runtime-detected non-agent process icon id (npm, yarn, etc.). Cleared when the process exits. */
  detectedProcessId?: string;
  /** Capability mode — sealed-at-spawn agent capability surface. Set when the terminal was cold-launched as a built-in agent. */
  capabilityAgentId?: BuiltInAgentId;
  /**
   * Correlation record for the `submissionToken` the query named (#12337).
   * Present only when {@link PtyClient.getTerminalAsync} was called with one;
   * absent means either "not asked" or "this terminal holds no record".
   */
  submission?: TerminalSubmissionRecord;
  /** Most recent handback marker observed for a request this terminal held (#12488). */
  lastHandback?: TerminalHandback;
  /** Present only when {@link PtyClient.getTerminalAsync} asked about the Codex limit (#17906). */
  codexLimit?: CodexLimitAnswer;
}

/**
 * Result of {@link PtyClient.gracefulKillByProjectConfirmed}. `confirmed` is
 * false only when a live host timed out without acknowledging the kill — the
 * caller must NOT clear restoration state in that case, or still-running agents
 * are orphaned. On the confirmed path `sessions` holds one entry per terminal
 * (agentSessionId null for non-agents / unresumable terminals).
 */
/**
 * One PTY incarnation ended, as the host reported it. Unlike the public `exit`,
 * emitted for a same-id respawn's predecessor too, whether main or the host
 * saw it replaced; `spawnedAt` names the incarnation (absent only from a host
 * that didn't send it).
 */
/** What {@link PtyClient.setSubmitDecorator} installs; null leaves a submission as it was. */
export type PtySubmitDecorator = (
  id: string,
  text: string,
  handbackCode: string | undefined
) => { text: string; handbackCode: string; handbackInstruction: "run" } | null;

/**
 * What a spawn is handed: `projectId: null` places the terminal in no project
 * on purpose (#17926), where an absent one takes the active project.
 */
export type PtyClientSpawnOptions = Omit<PtyHostSpawnOptions, "projectId" | "unplaced"> & {
  projectId?: string | null;
};

export interface PtyIncarnationExit {
  terminalId: string;
  spawnedAt?: number;
  exitCode: number;
  signal: number | null;
  /**
   * Daintree ended this incarnation: a kill was asked for before it exited,
   * or a newer one under the same id replaced it. Its status is then the
   * teardown's, not what it ran.
   */
  stopped?: true;
}

/** One incarnation died with its pty-host, and its terminal is being replayed as a new one. */
export interface PtyIncarnationLost {
  terminalId: string;
  launchGeneration: number;
}

export interface GracefulKillByProjectOutcome {
  confirmed: boolean;
  sessions: Array<{ id: string; agentSessionId: string | null }>;
}

export interface PtyClientConfig {
  /** Health check interval in milliseconds */
  healthCheckIntervalMs?: number;
  /** Whether to show dialog on crash */
  showCrashDialog?: boolean;
  /**
   * Override the V8 heap ceiling in MB of every PTY host shard. Without it each
   * shard, including the single host when the fabric is off, gets the
   * RAM-scaled budget from {@link shardHeapBudgetMb}. Primarily a test hook.
   */
  memoryLimitMb?: number;
  /**
   * When true the constructor wires up the host lifecycle but does NOT fork the
   * PTY host. The caller forks it later via {@link PtyClient.start} once its
   * prerequisites are met — for the app boot path that is the early PATH
   * refresh (#8625), deferred so the host fork no longer blocks the first
   * renderer load (#8827). Defaults to false so every other caller keeps the
   * construct-and-fork behavior.
   */
  deferStart?: boolean;
  /**
   * Force the PTY fabric (per-project host shards) on or off, overriding the
   * DAINTREE_PTY_FABRIC environment flag. Primarily a test hook.
   */
  fabric?: boolean;
  /** Override the concurrent project-shard cap. Primarily a test hook. */
  maxProjectShards?: number;
}

type ResolvedPtyClientConfig = Required<
  Omit<PtyClientConfig, "fabric" | "maxProjectShards" | "memoryLimitMb">
>;

const DEFAULT_CONFIG: ResolvedPtyClientConfig = {
  // 5s heartbeat. Watchdog checks the missed-pong count before incrementing,
  // so SIGKILL fires on the tick after 3 consecutive missed pongs — ~20s
  // worst-case detection. Was 30s (~90s detection), which left users staring
  // at frozen terminals long enough to assume the app had hung.
  healthCheckIntervalMs: 5000,
  showCrashDialog: true,
  deferStart: false,
};

const MAX_MISSED_HEARTBEATS = 3;
/**
 * A closed-terminal kill probes identity up to three times (before SIGTERM,
 * before SIGKILL, after it), each bounded at 3s, plus the escalation grace.
 */
const CLOSED_PROCESS_KILL_TIMEOUT_MS = 15_000;
/** The host only starts the trash expiry and answers; the shutdown runs on after. */
const END_TRASH_GRACE_TIMEOUT_MS = 5000;
/** One run of Main's tree-kill helper for roots a disposing host handed over. */
const HANDOFF_TREE_KILL_TIMEOUT_MS = 3000;
/** The host's own lane wait (30 s) plus the screen read, before main stops listening (#17909). */
const CONTINUE_CODEX_LIMIT_TIMEOUT_MS = 45_000;
/** One screen read in the host, before main counts the stop as not shown (#18510). */
const CHECK_LIMIT_STOP_TIMEOUT_MS = 10_000;
/**
 * How long quit waits, once the hosts have exited, for those kills: Main's
 * helper is usually cold, and it dies with Main. Only a host that could not
 * confirm its own kills costs this; the quit chain caps the total anyway.
 */
const HANDOFF_QUIT_WAIT_MS = 3500;

/**
 * Centralized per-operation timeout policy for PTY host RPC calls.
 * Keys are logical method labels forwarded to the broker's onTimeout hook
 * so timeouts can be attributed to specific operations in logs and metrics.
 */
const PTY_TIMEOUTS = {
  "graceful-kill": 5000,
  "graceful-kill-by-project": 10000,
  "kill-by-project": 10000,
  "get-serialized-state": 15000,
  "get-snapshot": 5000,
  "get-all-snapshots": 5000,
  "transition-state": 5000,
} as const satisfies Record<string, number>;

/**
 * Read and sanitize the persisted log-level override map. Invalid values are
 * dropped — the stored payload is `Record<string, string>` but user edits to
 * the config file could leave it in an unknown state, so we defensively
 * filter before seeding the cache.
 */
function readPersistedOverrides(): Record<string, string> {
  try {
    const raw = store.get("logLevelOverrides") ?? {};
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key === "string" && key && isValidLogOverrideLevel(value)) {
        clean[key] = value as string;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

/**
 * Input that answered what a terminal's screen asked, whoever sent it: Return,
 * a submitted line, or a key that answers an approval menu by itself (see
 * `terminalAnswerOf`). Emitted as `"terminal-input"` with the terminal id, so a
 * reader of the screen can tell it was answered without waiting for the screen
 * to change. Typing that answers nothing is not reported.
 */
export interface TerminalInputNotice {
  answer: TerminalAnswer;
}

/** An agent run with no first-prompt record yet (#15521). */
function takesFirstSend(options: PtyHostSpawnOptions | undefined): boolean {
  return options?.launchAgentId !== undefined && options.hasFirstPrompt !== true;
}

export class PtyClient extends EventEmitter {
  private config: ResolvedPtyClientConfig;
  private isDisposed = false;
  private submitDecorator: PtySubmitDecorator | null = null;
  private hostsExited: Promise<boolean> = Promise.resolve(true);
  /** Retired shards whose hosts are still tearing down; quit waits on them too. */
  private readonly retiringHostExits = new Set<Promise<boolean>>();

  /** Whether the PTY fabric (per-project host shards) is active. */
  private readonly fabricEnabled: boolean;
  /** Max concurrent project shards; overflow projects co-locate on the default shard. */
  private readonly projectShardCap: number;
  /** Per-shard V8 heap budget: RAM-scaled unless the config overrides it. */
  private readonly shardMemoryLimitMb: number;
  private readonly electronDir: string;
  /** Live shards by key: "main" plus one per project under the fabric. */
  private readonly shards = new Map<string, PtyShard>();
  /** The boot shard — always exists, never retired; the only shard when the fabric is off. */
  private readonly defaultShard: PtyShard;
  /** Placement lookups over the maps below — constructed once `defaultShard` exists. */
  private readonly placementRouter: ShardPlacementRouter;
  /** Ready/restart replay, crash cleanup and crash-budget migration over the maps below. */
  private readonly recovery: ShardRecoveryCoordinator;
  private readonly stopInputDemand: () => void;
  /** Per-shard router deps, built once per shard (broker + emitter proxy are shard-scoped). */
  private readonly shardRouterDeps = new WeakMap<PtyShard, PtyEventRouterDeps>();
  private shardCallbacksCache: ConstructorParameters<typeof PtyShard>[1] | null = null;
  /**
   * terminalId → owning shard key. Set at spawn admission, retargeted on
   * crash-loop migration, and dropped once no incarnation of the id remains
   * (final exit / failed spawn). The single source of truth for routing
   * per-terminal requests to the shard that actually holds the terminal.
   */
  private readonly terminalOwners = new Map<string, string>();
  /**
   * Exits the host reported, kept past the host's record of the terminal so a
   * wait for a closed panel's process still finds one the trash already let go
   * (#15728).
   */
  readonly recentExits = new RecentTerminalExits();
  /**
   * projectId → forced shard key. Written when a project shard exhausts its
   * crash budget (its terminals migrate to the default shard and stay there
   * for the rest of the session — no crash-loop ping-pong) and when the
   * project-shard cap overflows.
   */
  private readonly projectShardOverrides = new Map<string, string>();
  /** windowId → shard key currently holding (or pending) that window's MessagePort. */
  private readonly windowPortShard = new Map<number, string>();
  private readonly shardRetirementTimers = new Map<string, NodeJS.Timeout>();
  // Aggregated host signals. Consumers of "host-throttled" / "host-memory-warning"
  // treat the payload as THE terminal backend's state, so with multiple shards a
  // healthy sibling's release must not clear a struggling shard's warning — the
  // fabric ORs the per-shard booleans and only forwards aggregate transitions.
  private readonly signalAggregator = new HostSignalAggregator({
    emit: (event, payload) => this.emit(event, payload),
  });
  // The same per-shard transitions read as pressure episodes, for the UI's one
  // app-wide memory-pause indicator (#12375). Fed ahead of the aggregator,
  // which drops every transition that leaves its OR unchanged.
  private readonly memoryPauseTracker = new HostMemoryPauseTracker({
    onChange: (snapshot) => this.emit("host-memory-pause-changed", snapshot),
  });
  /** Mirrors the system-sleep watchdog pause so shards created mid-sleep stay quiet. */
  private healthChecksPaused = false;

  private pendingSpawns: Map<string, PtyHostSpawnOptions> = new Map();
  /** Each id's first restore-started generation in this process; see `getRestoreGeneration`. */
  private readonly restoreGenerations = new Map<string, number>();
  /**
   * The registration a spawn overwrote, held until that spawn's result. A spawn
   * for an id whose PTY is still live is rejected by the host
   * (TERMINAL_ALREADY_LIVE, #11341), but `spawn()` has already replaced the
   * live terminal's entry by then and the failure deletes it — leaving a
   * running terminal that `hasTerminal` reports gone and a crash would not
   * replay (#12498). Keyed by id, tagged with the displacing generation.
   */
  private displacedSpawns = new Map<string, { byGeneration: number; entry: PtyHostSpawnOptions }>();
  /** Terminals the host mirrors to Main: an explicit enable or any live lease. */
  private ipcDataMirrorIds = new Set<string>();
  private ipcDataMirrorExplicit = new Set<string>();
  /** Live leases by terminal, each its own token so a stale release finds nothing. */
  private ipcDataMirrorLeases = new Map<string, Set<object>>();
  private pendingKillCount: Map<string, number> = new Map();
  // Main spans every renderer view; a view-local restart guard cannot protect
  // its siblings. Consumed by the old exit or retired when its successor starts.
  private restartExitSuppression = new Set<string>();
  // Captures streamed back for a graceful kill that is still in flight, keyed
  // by project. Seeded when the call starts and dropped when it settles, so an
  // entry existing IS the "in flight" signal the router checks (#12180). The
  // owning `requestId` rides along so a straggling event from an abandoned
  // earlier kill of the same project can't file a dead terminal's id against
  // the current one.
  private partialGracefulKills = new Map<
    string,
    { requestId: string | null; results: Array<{ id: string; agentSessionId: string | null }> }
  >();
  private activeProjectId: string | null = null;
  private windowProjectContexts = new Map<
    number,
    { projectId: string | null; projectPath?: string; mode: "active" | "switch" }
  >();
  // Per-window UI-focused terminal id. Cached so it can be replayed to the host
  // on port reconnect (page reload clears the host's map on port-replace) and on
  // host restart (#5534) — the renderer only re-sends on an actual focus change,
  // so without replay a restart would strip focus prioritization until the next
  // click. `null` means the window has no focused terminal.
  private windowFocusedTerminals = new Map<number, string | null>();
  private deferInitialPoolWarm = false;
  private hostStartRequested = false;
  private terminalPids: Map<string, number> = new Map();
  /**
   * Windows: each terminal shell's creation time (UTC µs), as its host
   * reported once a census saw it. Used only while the PID still matches
   * {@link terminalPids}: it lets crash cleanup refuse a reused PID.
   */
  private terminalIdentities = new Map<string, { pid: number; startTime: number }>();
  /** Tree kills a disposing host handed over; quit waits for them, briefly. */
  private readonly handoffKills = new Set<Promise<void>>();
  private resourceMonitoringEnabled = false;
  private sessionPersistSuppressed = false;
  // Cached for replay in respawnPendingForShard(): both sends are fire-and-forget,
  // so a restarted host would otherwise boot on balanced governor thresholds and
  // the ProcessTreeCache constructor default until the next profile change.
  private lastResourceProfile: ResourceProfile | null = null;
  /** Last fallback-eligible project set pushed to the shards (#12557); replayed on shard boot. */
  private fallbackEligibleProjects: string[] = [];
  /** Last frozen-view project set pushed to the shards (#17038); replayed on shard boot. */
  private frozenViewProjects: string[] = [];
  /** Last cached-view project set pushed to the shards (#18365); replayed on shard boot. */
  private cachedViewProjects: string[] = [];
  /** Drive leases a remote client is party to; replayed on shard boot. */
  private driveLeases: PtyHostDriveLease[] = [];
  /** Per-connection holder identity, echoed to the host on every (re)connect (#12557). */
  private windowPortHolders = new Map<number, number>();
  private lastProcessTreePollIntervalMs: number | null = null;

  /**
   * Cap on pendingSpawns to prevent restart-storm amplification. If the host
   * crashes during spawn and the respawn replay walks the map, an unbounded map
   * lets the next crash grow the replay burst. Capping admission keeps the
   * respawn fan-out bounded under repeated crashes.
   */
  private readonly MAX_PENDING_SPAWNS = 250;

  /**
   * Cap on pendingKillCount to prevent unbounded growth after repeated host
   * crashes. Entries are decremented via "exit" events; if the host crashes
   * before emitting them, entries persist. 2x MAX_PENDING_SPAWNS since kills
   * are fire-and-forget IPC messages with no replay cost.
   */
  private readonly MAX_PENDING_KILLS = 500;

  /**
   * Callback to notify renderer when MessagePorts need to be refreshed. Called
   * with a windowId to refresh one window (fabric shard restart / port
   * reroute) or with no argument to refresh every window (legacy host
   * restart).
   */
  private onPortRefresh: ((windowId?: number) => void) | null = null;

  /** Refresh callbacks for auxiliary connections, keyed by connection id. */
  private readonly auxPortRefresh = new Map<number, () => void>();

  /** Cached log-level overrides. Replayed on every host spawn/restart via the
   * `ready` event, which is the first moment the child's message listener is
   * attached (push-on-spawn would race and silently drop the first message).
   * Seeded from the persisted store so boot-time host spawns inherit the
   * user's saved configuration without waiting for renderer IPC. */
  private logLevelOverridesCache: Record<string, string> = readPersistedOverrides();

  /**
   * Default-shard accessors. Internal code uses these wherever the singleton
   * client used its single lifecycle/watchdog (ready gate, boot wait); the
   * adversarial/watchdog test suites also reach them via casts, so keep the
   * names stable.
   */
  private get lifecycle(): PtyHostLifecycle {
    return this.defaultShard.lifecycle;
  }

  /** @internal Default-shard watchdog — kept for the watchdog/handshake test suites. */
  get healthWatchdog(): PtyHealthWatchdog {
    return this.defaultShard.watchdog;
  }

  constructor(config: PtyClientConfig = {}) {
    super();
    const { fabric, maxProjectShards: shardCapOverride, memoryLimitMb, ...baseConfig } = config;
    this.config = { ...DEFAULT_CONFIG, ...baseConfig };
    this.fabricEnabled = fabric ?? isPtyFabricEnabled();
    this.projectShardCap = shardCapOverride ?? maxProjectShards(os.cpus().length);
    // The single host carries every project's terminals when the fabric is off,
    // so a fixed 512 MB cap stalled high-RAM machines on the governor's global
    // PTY pause (#10948).
    this.shardMemoryLimitMb = memoryLimitMb ?? shardHeapBudgetMb(os.totalmem());
    installWindowsTreeKillNotice();

    // SharedArrayBuffer cannot be sent to Electron UtilityProcess via postMessage
    // ("An object could not be cloned"). This is a Chromium structured clone limitation
    // that affects all platforms. Use IPC fallback for terminal I/O.
    console.log("[PtyClient] Using IPC mode (SharedArrayBuffer not supported in UtilityProcess)");
    if (this.fabricEnabled) {
      console.log(
        `[PtyClient] PTY fabric enabled: per-project host shards (cap ${this.projectShardCap}, heap ${this.shardMemoryLimitMb}MB/shard)`
      );
    }

    this.electronDir = path.basename(__dirname) === "chunks" ? path.dirname(__dirname) : __dirname;

    this.defaultShard = this.ensureShard(DEFAULT_SHARD_KEY);
    this.placementRouter = new ShardPlacementRouter({
      fabricEnabled: this.fabricEnabled,
      projectShardCap: this.projectShardCap,
      defaultShard: this.defaultShard,
      shards: this.shards,
      terminalOwners: this.terminalOwners,
      projectShardOverrides: this.projectShardOverrides,
      windowPortShard: this.windowPortShard,
      windowProjectContexts: this.windowProjectContexts,
      ensureShard: (key) => this.ensureShard(key),
      logWarn,
    });
    this.stopInputDemand = onTerminalInputDemand(() => this.syncInputObserved());
    this.recovery = new ShardRecoveryCoordinator({
      fabricEnabled: this.fabricEnabled,
      shards: this.shards,
      pendingSpawns: this.pendingSpawns,
      displacedSpawns: this.displacedSpawns,
      pendingKillCount: this.pendingKillCount,
      terminalOwners: this.terminalOwners,
      projectShardOverrides: this.projectShardOverrides,
      windowPortShard: this.windowPortShard,
      restartExitSuppression: this.restartExitSuppression,
      ipcDataMirrorIds: this.ipcDataMirrorIds,
      terminalPids: this.terminalPids,
      terminalIdentities: this.terminalIdentities,
      isDisposed: () => this.isDisposed,
      healthChecksPaused: () => this.healthChecksPaused,
      logLevelOverrides: () => this.logLevelOverridesCache,
      globalConfig: () => ({
        resourceMonitoringEnabled: this.resourceMonitoringEnabled,
        sessionPersistSuppressed: this.sessionPersistSuppressed,
        lastResourceProfile: this.lastResourceProfile,
        lastProcessTreePollIntervalMs: this.lastProcessTreePollIntervalMs,
        fallbackEligibleProjects: this.fallbackEligibleProjects,
        frozenViewProjects: this.frozenViewProjects,
        cachedViewProjects: this.cachedViewProjects,
        driveLeases: this.driveLeases,
      }),
      hasPortRefreshConsumers: () => Boolean(this.onPortRefresh) || this.auxPortRefresh.size > 0,
      ownerKey: (id) => this.ownerKey(id),
      ensureShard: (key) => this.ensureShard(key),
      cancelShardRetirement: (key) => this.cancelShardRetirement(key),
      connectMessagePort: (windowId, port) => this.connectMessagePort(windowId, port),
      notifyPortRefresh: (windowId) => this.notifyPortRefresh(windowId),
      flushPendingMessagePortsForShard: (shard) => this.flushPendingMessagePortsForShard(shard),
      syncProjectContextToShard: (shard, skipWindowIds) =>
        this.syncProjectContextToShard(shard, skipWindowIds),
      trackRetiringHost: (exit) => this.trackRetiringHost(exit),
      dropShardSignals: (shardKey) => this.dropShardSignals(shardKey),
      terminalLost: (id) => this.emit("terminal-lost", id),
      incarnationLost: (id, launchGeneration) => {
        const fact: PtyIncarnationLost = { terminalId: id, launchGeneration };
        this.emit("incarnation-lost", fact);
        // The host that observed this run's update footer died with it, so no
        // clear will come from there (#17905).
        bridgePtyEvent({
          type: "agent-update-installed-changed",
          terminalId: id,
          updateInstalled: null,
          timestamp: Date.now(),
        });
      },
      logWarn,
    });

    if (!this.config.deferStart) {
      this.start();
    }
  }

  /** Get or create the shard for a key. Forks immediately once start() has been requested. */
  private ensureShard(key: string): PtyShard {
    this.cancelShardRetirement(key);
    const existing = this.shards.get(key);
    if (existing) return existing;

    const shard = new PtyShard(
      {
        key,
        serviceName: shardServiceName(key),
        memoryLimitMb: this.shardMemoryLimitMb,
        electronDir: this.electronDir,
        healthCheckIntervalMs: this.config.healthCheckIntervalMs,
        maxMissedHeartbeats: MAX_MISSED_HEARTBEATS,
        // Project shards always defer the boot-time homedir pool warm: their
        // first project context immediately drains the pool to the project
        // path, so a homedir warm would only spawn shells for the drain to
        // kill. The default shard keeps the boot-restore deferral flag (#10393).
        deferInitialPoolWarm:
          key === DEFAULT_SHARD_KEY ? () => this.deferInitialPoolWarm : () => true,
        resyncContextOnFirstReady: key !== DEFAULT_SHARD_KEY,
      },
      this.shardCallbacks()
    );
    this.shards.set(key, shard);
    if (key !== DEFAULT_SHARD_KEY) {
      console.log(`[PtyClient] Created PTY shard '${key}' (${shard.serviceName})`);
    }
    if (this.hostStartRequested) {
      shard.start();
    }
    return shard;
  }

  private shardCallbacks(): ConstructorParameters<typeof PtyShard>[1] {
    if (this.shardCallbacksCache) return this.shardCallbacksCache;
    this.shardCallbacksCache = {
      onMessage: (shard, event) => {
        if (this.handleTreeKillEvent(shard, event)) return;
        this.handleShardEvent(shard, event);
      },
      // The host already wrote this entry to the shared log file — mirror it
      // into Main's buffer and the renderer, never to disk again (#12544).
      // Shard-agnostic: the entry carries its own source and timestamp.
      onHostLog: (event) => ingestHostLogEvent(event),
      onExitSync: (shard, { fallbackCrashType }) => {
        shard.watchdog.stop();
        if (this.isDisposed) {
          return;
        }
        this.recovery.cleanupOrphanedPtysForShard(shard, fallbackCrashType);
        shard.broker.clear(new BrokerError("HOST_EXITED", "Pty host exited"));
        shard.shouldResyncProjectContext = true;
        this.clearPauseDurationsOfShard(shard);
        // The crashed shard's throttle/memory-warning holds are gone with the
        // process; recompute the aggregate so a sibling-free release isn't
        // stuck behind a dead shard's stale hold. Only for the shard that
        // still holds the key: a retired shard already dropped its signals,
        // and its late exit must not erase a same-key replacement's.
        if (this.shards.get(shard.key) === shard) {
          this.dropShardSignals(shard.key);
        }
      },
      onCrashClassified: (shard, { crashType, payload }) => {
        this.recovery.cleanupOrphanedPtysForShard(shard, crashType);
        if (payload) {
          this.emitCrashDetailsForShard(shard, payload);
        }
      },
      onMaxRestartsReached: (shard, code) => {
        if (shard.key === DEFAULT_SHARD_KEY || !this.fabricEnabled) {
          this.emit("host-crash", code);
          return;
        }
        this.recovery.migrateShardTerminalsToDefault(shard, code);
      },
      onForkFailed: (shard) => {
        if (shard.key === DEFAULT_SHARD_KEY || !this.fabricEnabled) {
          this.emit("host-crash", -1);
          return;
        }
        // fork() throws synchronously — possibly mid-spawn/ensureShard, before
        // the caller has registered the terminal it was placing here. Defer the
        // containment one tick so the in-flight registration lands first and
        // the migration replays it on the default shard. No restart is ever
        // scheduled after a fork failure, so without this the project's
        // terminals would route to a permanently dead shard while every window
        // showed a global backend-crashed banner.
        setImmediate(() => {
          if (this.isDisposed || shard.retired) return;
          this.recovery.migrateShardTerminalsToDefault(shard, -1);
        });
      },
      emitCrashDetails: (shard, payload) => {
        this.emitCrashDetailsForShard(shard, payload);
      },
      onBrokerTimeout: (_shard, requestId, method) => {
        console.warn(`[PtyClient] Request timeout: ${method ? `${method} ` : ""}(${requestId})`);
      },
      isClientDisposed: () => this.isDisposed,
      logInfo: (message) => logInfo(message),
      logWarn: (message) => logWarn(message),
    };
    return this.shardCallbacksCache;
  }

  /**
   * Windows tree-kill traffic, taken before the router because a handoff comes
   * from a host that is already disposing — its shard retired, and every other
   * event from it dropped. Returns whether the event was one of these.
   */
  private handleTreeKillEvent(shard: PtyShard, event: PtyHostEvent): boolean {
    switch (event.type) {
      case "terminal-identity":
        if (!shard.retired) this.recordTerminalIdentity(event.id, event.pid, event.startTime);
        return true;
      case "tree-kill-handoff":
        this.finishHandedOffTreeKills(shard, event.roots);
        return true;
      case "tree-kill-unavailable":
        reportWindowsTreeKillUnavailable(event.reason, shard.serviceName);
        return true;
      default:
        return false;
    }
  }

  private recordTerminalIdentity(id: string, pid: number, startTime: number): void {
    if (this.terminalPids.get(id) !== pid) return;
    if (!Number.isSafeInteger(startTime) || startTime <= 0) return;
    for (const known of this.terminalIdentities.keys()) {
      if (!this.terminalPids.has(known)) this.terminalIdentities.delete(known);
    }
    this.terminalIdentities.set(id, { pid, startTime });
  }

  /**
   * End trees a disposing host's exit batch could not confirm. Its helper died
   * with it, and with it whatever pinned those PIDs, so each goes with the
   * identity the host recorded: the helper here ends nothing that has taken a
   * PID over since. Kept on {@link handoffKills} so a quit waits for it.
   */
  private finishHandedOffTreeKills(
    shard: PtyShard,
    roots: ReadonlyArray<{ pid: number; startTime: number }>
  ): void {
    if (process.platform !== "win32" || !Array.isArray(roots)) return;
    const targets: WindowsTreeKillTarget[] = roots.flatMap((root) =>
      Number.isSafeInteger(root?.pid) &&
      root.pid > 0 &&
      root.pid !== process.pid &&
      Number.isSafeInteger(root?.startTime) &&
      root.startTime > 0
        ? [{ pid: root.pid, startTime: root.startTime }]
        : []
    );
    if (targets.length === 0) return;
    console.warn(
      `[PtyClient] ${shard.serviceName} handed over ${targets.length} tree kill(s) its teardown could not confirm; finishing them here`
    );
    const kill: Promise<void> = killWindowsProcessTrees(targets, {
      timeoutMs: HANDOFF_TREE_KILL_TIMEOUT_MS,
    })
      .then(
        (results) => {
          results.forEach((result, index) => {
            const problem = describeWindowsTreeKillProblem(result);
            if (problem)
              console.warn(`[PtyClient] Handed-over pid=${targets[index].pid}: ${problem}`);
          });
        },
        (err: unknown) => {
          console.warn("[PtyClient] Handed-over tree kill failed:", err);
        }
      )
      .finally(() => this.handoffKills.delete(kill));
    this.handoffKills.add(kill);
  }

  /** Every handed-over kill, or {@link HANDOFF_QUIT_WAIT_MS}, whichever is first. */
  private async settleHandoffKills(): Promise<void> {
    if (this.handoffKills.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([...this.handoffKills]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, HANDOFF_QUIT_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  private handleShardEvent(shard: PtyShard, event: PtyHostEvent): void {
    if (shard.retired) return;
    let deps = this.shardRouterDeps.get(shard);
    if (!deps) {
      deps = this.buildRouterDeps(shard);
      this.shardRouterDeps.set(shard, deps);
    }
    routeHostEvent(event, deps);
  }

  private buildRouterDeps(shard: PtyShard): PtyEventRouterDeps {
    return {
      isDisposed: () => this.isDisposed || shard.retired,
      isForeignTerminal: (id) => {
        const owner = this.terminalOwners.get(id);
        return owner !== undefined && owner !== shard.key;
      },
      broker: shard.broker,
      emitter: new ShardEventEmitter((event, args) => this.emitFromShard(shard, event, args)),
      state: {
        pendingSpawns: this.pendingSpawns,
        pendingKillCount: this.pendingKillCount,
        terminalPids: this.terminalPids,
      },
      callbacks: {
        onReady: () => {
          this.recovery.handleShardReady(shard);
          // A restart drops the owners of preserved entries that died with the
          // old process, which can leave the shard holding nothing (#16811).
          this.scheduleIdleSweep();
        },
        onPong: () => shard.watchdog.recordPong(),
        onTerminalRemovedFromTrash: (id) => getTrashedPidTracker().removeTrashed(id),
        // #13176: every PTY joins the crash-safe tier (Job Object / POSIX
        // supervisor) so a hard Daintree crash leaves no terminal's tree
        // running. The host stamps the owning incarnation on the event; one
        // without it falls back to the ledger, which recorded this launch
        // before the spawn was sent.
        onTerminalPid: (id, pid, launchGeneration) => {
          terminalCrashReapService.attachTerminal(
            id,
            pid,
            launchGeneration ?? getLifecycleLedger().currentGeneration(id)
          );
        },
        // Lifecycle-ledger bookkeeping. Exits carry the host-adopted
        // launchGeneration so a stale exit arriving after a same-id respawn
        // closes its own incarnation, never the successor.
        onTerminalExit: (id, exitCode, launchGeneration, signal, spawnedAt, stopped) => {
          terminalCrashReapService.detachTerminal(id, launchGeneration);
          const ledger = getLifecycleLedger();
          const generation = launchGeneration ?? ledger.currentGeneration(id);
          if (generation !== undefined && ledger.currentGeneration(id) !== undefined) {
            ledger.recordClose(id, generation, "exit", exitCode);
          }
          this.recentExits.record({
            terminalId: id,
            launchGeneration: generation,
            exitCode,
            signal,
          });
          // Main-only, and for every incarnation: the public `exit` drops one a
          // same-id respawn superseded, but that exit still ends its own run.
          const fact: PtyIncarnationExit = { terminalId: id, exitCode, signal: signal ?? null };
          if (spawnedAt !== undefined) fact.spawnedAt = spawnedAt;
          if (stopped) fact.stopped = true;
          this.emit("incarnation-exit", fact);
        },
        // A preserved exit leaves its entry on this shard: reads of its final
        // screen and the pane's eventual kill must still reach it there, and
        // the shard must outlive it, until the host reports it removed (#16811).
        onCurrentExit: (id, preserved) => {
          // Only the owning shard's exit speaks for the owner: another shard's
          // is an incarnation the id has already moved away from.
          if (preserved || this.terminalOwners.get(id) !== shard.key) return;
          this.releaseTerminalOwner(id);
        },
        onTerminalRemoved: (id) => {
          if (this.terminalOwners.get(id) !== shard.key) return;
          if (this.releaseTerminalOwner(id)) this.scheduleIdleSweep();
        },
        // Per-terminal captures streamed while a graceful kill is still
        // running (#12180). Recorded only while a call for that project is in
        // flight, so a late event from an abandoned request can't seed a stale
        // entry for the next one.
        onGracefulKillProgress: (projectId, requestId, result) => {
          const inFlight = this.partialGracefulKills.get(projectId);
          if (inFlight?.requestId === requestId) inFlight.results.push(result);
        },
        onSpawnResult: (id, result) => {
          this.settleDisplacedSpawn(id, result);
          const ledger = getLifecycleLedger();
          // Prefer the generation echoed by the host: a stale result from a
          // killed predecessor must record against its own incarnation (where
          // the ledger rejects it as stale), never the live successor's.
          const generation = result.launchGeneration ?? ledger.currentGeneration(id);
          if (generation === undefined || ledger.currentGeneration(id) === undefined) return;
          const resolved = ledger.recordSpawnResolved(id, generation, result.success);
          if (resolved.accepted && !result.success) {
            ledger.recordClose(id, generation, `spawn-failed:${result.error?.code ?? "UNKNOWN"}`);
          }
        },
        // Resize is a live-state op: only the current incarnation's geometry is
        // meaningful. `recordResize` rejects anything but the current
        // generation, so an echo that crossed the kill/respawn boundary is
        // dropped here instead of overwriting the successor's applied dims.
        // `isCurrent` rather than `recordResize`: routing must not have a side
        // effect. The echo now fires on every resize, and a burst after a
        // kill/respawn would otherwise push one anomaly per rejected echo,
        // evicting genuinely useful lifecycle anomalies from the bounded ring.
        acceptResizeResult: (id, result) => {
          if (result.launchGeneration === null) return false;
          return getLifecycleLedger().isCurrent(id, result.launchGeneration);
        },
        onFirstPromptWritten: (id, launchGeneration, firstPrompt) =>
          this.acceptFirstPrompt(id, launchGeneration, firstPrompt),
        onInputWritten: (id, projectId, input) =>
          publishTerminalInput({ terminalId: id, projectId, input }),
      },
      logWarn: (message) => console.warn(message),
    };
  }

  /**
   * Owner entries live until neither an incarnation of the id nor an entry the
   * host kept for a preserved exit remains: a kill followed by a same-id
   * respawn keeps the entry (retargeted by spawn). True when this released it.
   */
  private releaseTerminalOwner(id: string): boolean {
    if (this.pendingSpawns.has(id) || this.pendingKillCount.has(id)) return false;
    return this.terminalOwners.delete(id);
  }

  /**
   * Every event the per-shard router would emit funnels through here so the
   * fabric can do cross-shard bookkeeping before forwarding on the public
   * emitter: idle-shard sweeps after final exits (whose owner release the
   * router's `onCurrentExit` already ran), and OR-aggregation of the
   * process-scoped host signals.
   */
  private emitFromShard(shard: PtyShard, event: string, args: unknown[]): boolean {
    if (event === "exit") {
      const emitted = this.emit(event, ...args);
      this.scheduleIdleSweep();
      return emitted;
    }
    if (event === "spawn-result") {
      const result = args[1] as SpawnResult;
      if (!result.success) {
        this.releaseTerminalOwner(args[0] as string);
        const emitted = this.emit(event, ...args);
        this.scheduleIdleSweep();
        return emitted;
      }
      return this.emit(event, ...args);
    }
    if (event === "host-throttled") {
      return this.emitAggregatedThrottle(shard, args[0] as HostThrottlePayload);
    }
    if (event === "host-memory-warning") {
      return this.emitAggregatedMemoryWarning(shard, args[0] as HostMemoryWarningPayload);
    }
    return this.emit(event, ...args);
  }

  private emitAggregatedThrottle(shard: PtyShard, payload: HostThrottlePayload): boolean {
    this.memoryPauseTracker.recordThrottle(shard.key, payload);
    return this.signalAggregator.recordThrottle(shard.key, payload);
  }

  private emitAggregatedMemoryWarning(shard: PtyShard, payload: HostMemoryWarningPayload): boolean {
    this.memoryPauseTracker.recordMemoryWarning(shard.key, payload.isWarning);
    return this.signalAggregator.recordMemoryWarning(shard.key, payload);
  }

  /**
   * `host-crash-details` drives the renderer's global "backend recovering"
   * state (`terminal:backend-recovering` broadcast to every window), and that
   * state is only cleared by a `terminal:backend-ready` — which the fabric
   * sends targeted, to the crashed shard's windows alone. Broadcasting a
   * project shard's crash would therefore wedge every unrelated window in
   * "recovering" forever. Keep the global event for the default shard (and
   * the singleton path) and contain project-shard crashes to a log; their
   * recovery is the shard restart + targeted port refresh.
   */
  private emitCrashDetailsForShard(
    shard: PtyShard,
    payload: Parameters<ConstructorParameters<typeof PtyShard>[1]["emitCrashDetails"]>[1]
  ): void {
    if (shard.key === DEFAULT_SHARD_KEY || !this.fabricEnabled) {
      this.emit("host-crash-details", payload);
      return;
    }
    logWarn(
      `[PtyClient] PTY shard '${shard.key}' crashed (${payload.crashType}, code ${payload.code}); recovering shard-locally`
    );
  }

  /**
   * Drop a departed shard's attribution from the aggregated signals and emit
   * the release edge if the aggregate flipped — a retired/crashed shard must
   * not pin "throttled"/"memory warning" on forever.
   */
  /**
   * A host's pause-duration gauge names a terminal as cleared only on the tick
   * after its hold ends, and the host that exited can't say it any more: its
   * replacement starts with nothing held. Clear every live terminal it owned,
   * on its own route, so no pane keeps a duration from the dead host (#17575).
   * That includes one whose kill was still waiting for an exit the dead host
   * will never send; one already exited (a preserved entry) had its duration
   * cleared on exit.
   */
  private clearPauseDurationsOfShard(shard: PtyShard): void {
    const owned: string[] = [];
    for (const [id, owner] of this.terminalOwners) {
      if (owner !== shard.key) continue;
      if (this.pendingSpawns.has(id) || this.pendingKillCount.has(id)) owned.push(id);
    }
    if (owned.length === 0) return;
    this.handleShardEvent(shard, {
      type: "terminal-reliability-metric",
      payload: {
        terminalId: "resource-governor",
        metricType: "pause-duration-gauge",
        timestamp: Date.now(),
        perTerminalHeld: [],
        clearedTerminalIds: owned,
      },
    });
  }

  private dropShardSignals(shardKey: string): void {
    this.signalAggregator.dropShard(shardKey);
    this.memoryPauseTracker.dropShard(shardKey);
  }

  /** The terminal hosts' memory pause as last published to the UI (#12375). */
  getHostMemoryPause(): HostMemoryPauseSnapshot {
    return this.memoryPauseTracker.getSnapshot();
  }

  /**
   * Fork the PTY host shards. Called automatically from the constructor unless
   * `deferStart` was set, in which case the caller invokes this once the early
   * PATH refresh has resolved so node-pty inherits the user's full PATH
   * (#8625/#8827). Idempotent — a second call once the host has already been
   * requested is a no-op, so the multi-window boot path can call it
   * unconditionally. Auto-restarts go through each shard's `lifecycle.start()`
   * directly and are unaffected by this guard.
   */
  start(): void {
    if (this.hostStartRequested) {
      return;
    }
    this.hostStartRequested = true;
    for (const shard of this.shards.values()) {
      shard.start();
    }
    console.log("[PtyClient] Pty Host started");
  }

  /** Whether {@link PtyClient.start} has forked (or requested) the host yet. */
  isHostStarted(): boolean {
    return this.hostStartRequested;
  }

  /**
   * OS pid of the pty-host serving `windowId` (the default shard unless the
   * fabric placed the window elsewhere), or null when no host is live. Lets a
   * fault-mode E2E hook really kill the host rather than simulate its death.
   */
  getHostPidForWindow(windowId: number): number | null {
    return this.shardForWindow(windowId).getHostPid();
  }

  /**
   * Mark the host fork as a project-restoring boot: the host skips its
   * boot-time homedir pool warm because the set-active-project sent right
   * after ready drains the pool to the project path anyway (#10393). The
   * host falls back to a homedir warm if the restore falls through, and the
   * flag is re-read on every restart fork — context replay re-warms the pool
   * either way. Call before {@link start}.
   */
  setDeferInitialPoolWarm(defer: boolean): void {
    this.deferInitialPoolWarm = defer;
  }

  /** Wait for the (default-shard) host to be ready — the boot gate. */
  async waitForReady(): Promise<void> {
    return this.lifecycle.waitForReady();
  }

  // ── Placement ────────────────────────────────────────────────────────────
  // Fabric invariant: one project → one shard. A project's terminals never
  // split across shards, so per-project ops (kill-by-project, rollup rows,
  // pool warm) stay single-shard and (A)→(B) packing evolutions stay internal.

  /** Owner shard key for a terminal id; unknown ids fall back to the default shard. */
  private ownerKey(id: string): string {
    return this.placementRouter.ownerKey(id);
  }

  private shardForTerminal(id: string): PtyShard {
    return this.placementRouter.shardForTerminal(id);
  }

  /** Pure placement lookup — never creates shards or records overrides. */
  private peekPlacementKey(projectId: string | null | undefined): string {
    return this.placementRouter.peekPlacementKey(projectId);
  }

  private ensureShardForProject(projectId: string | null | undefined): PtyShard {
    return this.placementRouter.ensureShardForProject(projectId);
  }

  /** Shard that owns a project's terminals (for queries/kills) — never creates. */
  private shardForProjectQuery(projectId: string): PtyShard {
    return this.placementRouter.shardForProjectQuery(projectId);
  }

  /** Shard key a window's port should route to, from its current project context. */
  private shardKeyForWindowContext(windowId: number): string {
    return this.placementRouter.shardKeyForWindowContext(windowId);
  }

  /** Shard that receives window-scoped messages (focus): the port holder, else the context owner. */
  private shardForWindow(windowId: number): PtyShard {
    return this.placementRouter.shardForWindow(windowId);
  }

  /** Shards to fan aggregate queries over. Falls back to the default shard so callers keep the legacy timeout→sentinel path when nothing is ready. */
  private fanOutShards(): PtyShard[] {
    return this.placementRouter.fanOutShards();
  }

  // ── Idle shard retirement ────────────────────────────────────────────────
  // A project shard's process lives while its project has terminals or a
  // window; when the last reference drops it lingers briefly, then exits,
  // releasing every FD and byte of heap it held. This binds terminal-tier
  // resource lifetime to the shard instead of the renderer view — the
  // structural fix for eviction leaking PTY FDs/RSS into a shared host.

  private shardIsIdle(key: string): boolean {
    for (const owner of this.terminalOwners.values()) {
      if (owner === key) return false;
    }
    for (const ctx of this.windowProjectContexts.values()) {
      if (ctx.projectId !== null && this.peekPlacementKey(ctx.projectId) === key) return false;
    }
    for (const portKey of this.windowPortShard.values()) {
      if (portKey === key) return false;
    }
    return true;
  }

  private scheduleIdleSweep(): void {
    if (!this.fabricEnabled || this.isDisposed) return;
    for (const key of this.shards.keys()) {
      if (key === DEFAULT_SHARD_KEY) continue;
      this.maybeScheduleShardRetirement(key);
    }
  }

  private maybeScheduleShardRetirement(key: string): void {
    if (!this.shardIsIdle(key)) return;
    const existing = this.shardRetirementTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.shardRetirementTimers.delete(key);
      if (this.isDisposed || !this.shardIsIdle(key)) return;
      const shard = this.shards.get(key);
      if (!shard) return;
      console.log(`[PtyClient] Retiring idle PTY shard '${key}'`);
      this.shards.delete(key);
      this.trackRetiringHost(shard.dispose());
      this.dropShardSignals(key);
    }, PTY_SHARD_IDLE_LINGER_MS);
    timer.unref?.();
    this.shardRetirementTimers.set(key, timer);
  }

  private cancelShardRetirement(key: string): void {
    const timer = this.shardRetirementTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.shardRetirementTimers.delete(key);
    }
  }

  /**
   * When a window's project context now places it on a different shard than
   * the one holding its MessagePort, move the port: an undelivered pending
   * port transfers directly; a delivered one is re-minted via the targeted
   * port-refresh callback (a transferred MessagePort cannot be recalled from
   * a utility process).
   */
  private rerouteWindowPortIfNeeded(windowId: number): void {
    if (!this.fabricEnabled) return;
    const currentKey = this.windowPortShard.get(windowId);
    if (currentKey === undefined) return;
    const targetKey = this.shardKeyForWindowContext(windowId);
    if (currentKey === targetKey) return;
    const current = this.shards.get(currentKey);
    const pendingPort = current?.pendingMessagePorts.get(windowId);
    if (current && pendingPort) {
      current.pendingMessagePorts.delete(windowId);
      this.connectMessagePort(windowId, pendingPort);
      return;
    }
    if (!this.onPortRefresh && !this.auxPortRefresh.has(windowId)) return;
    console.log(
      `[PtyClient] Rerouting window ${windowId} PTY port: shard '${currentKey}' → '${targetKey}'`
    );
    this.notifyPortRefresh(windowId);
  }

  /**
   * Set callback for MessagePort refresh. Called with no argument on a legacy
   * full-host restart (refresh every window) and with a windowId when the
   * fabric restarts or reroutes a single window's shard.
   */
  setPortRefreshCallback(callback: (windowId?: number) => void): void {
    this.onPortRefresh = callback;
  }

  /**
   * Own the port refresh for an auxiliary connection that no window re-brokers
   * (a remote endpoint's synthetic window). Its callback replaces the window
   * callback for that id and also runs on a full-host refresh. Pass null to
   * unregister.
   */
  setAuxConnectionRefresh(connectionId: number, callback: (() => void) | null): void {
    if (callback) this.auxPortRefresh.set(connectionId, callback);
    else this.auxPortRefresh.delete(connectionId);
  }

  private notifyPortRefresh(windowId?: number): void {
    if (windowId === undefined) {
      this.onPortRefresh?.();
      for (const refresh of [...this.auxPortRefresh.values()]) refresh();
      return;
    }
    const aux = this.auxPortRefresh.get(windowId);
    if (aux) aux();
    else this.onPortRefresh?.(windowId);
  }

  /**
   * Update the cached log-level overrides and push immediately to every ready
   * shard. On every subsequent restart the cached map is replayed via the
   * `ready` handler — callers don't need to track restarts themselves.
   */
  setLogLevelOverrides(overrides: Record<string, string>): void {
    this.logLevelOverridesCache = { ...overrides };
    for (const shard of this.shards.values()) {
      if (shard.lifecycle.isInitialized && shard.lifecycle.child) {
        shard.send({ type: "set-log-level-overrides", overrides: this.logLevelOverridesCache });
      }
    }
  }

  /**
   * Push the current plugin-agent registry to every ready shard so their
   * activity monitors can resolve plugin detection patterns (#10587). Called
   * by `PluginService` after a plugin load/unload changes the registry. Reads
   * the authoritative main snapshot at call time; on a host restart the
   * registry is replayed from the `ready` handler, so callers don't track
   * restarts themselves. No-op for shards that aren't ready yet — the ready
   * replay covers that window.
   */
  syncPluginAgentRegistry(): void {
    for (const shard of this.shards.values()) {
      if (shard.lifecycle.isInitialized && shard.lifecycle.child) {
        shard.send({ type: "set-plugin-agent-registry", registry: getPluginAgentRegistry() });
      }
    }
  }

  /**
   * Push the current plugin process-tool registry to every ready shard so their
   * `ProcessDetector` resolves plugin-contributed command → icon detections
   * (#11613). Same contract as {@link syncPluginAgentRegistry}: called by
   * `PluginService` after a plugin load/unload, reads the authoritative main
   * snapshot at call time, and leaves the restart case to the `ready` replay.
   */
  syncPluginProcessToolRegistry(): void {
    for (const shard of this.shards.values()) {
      if (shard.lifecycle.isInitialized && shard.lifecycle.child) {
        shard.send({
          type: "set-plugin-process-tool-registry",
          registry: getPluginProcessToolRegistry(),
        });
      }
    }
  }

  /**
   * Have the ready shards report input, or stop (#18528), as the feed gains its
   * first listener or loses its last. One that isn't ready reads it then.
   */
  private syncInputObserved(): void {
    const observed = isTerminalInputObserved();
    for (const shard of this.shards.values()) {
      if (shard.lifecycle.isInitialized && shard.lifecycle.child) {
        shard.send({ type: "set-input-observed", observed });
      }
    }
  }

  private flushPendingMessagePortsForShard(shard: PtyShard): void {
    if (!shard.lifecycle.child || shard.pendingMessagePorts.size === 0) {
      return;
    }

    const pending = new Map(shard.pendingMessagePorts);
    shard.pendingMessagePorts.clear();
    // Re-enter connectMessagePort rather than posting directly: placement may
    // have moved while the port waited (project switch, crash migration), and
    // the connect path re-derives the owning shard.
    for (const [windowId, port] of pending) {
      this.connectMessagePort(windowId, port);
    }
  }

  /**
   * Forward MessagePort to the owning shard for direct Renderer↔PtyHost
   * communication. The owning shard is derived from the window's current
   * project context; when the port previously lived on a different shard the
   * old shard gets an explicit disconnect so it can tear down its per-window
   * queue/batcher state.
   */
  connectMessagePort(windowId: number, port: MessagePortMain, holderWebContentsId?: number): void {
    // Remembered per connection so the internal re-entries (shard reroute,
    // restart replay, pending-port flush) carry the same identity as the
    // original broker — they re-send the same port, so the recipient is
    // unchanged and must keep being named (#12557).
    if (holderWebContentsId !== undefined) {
      this.windowPortHolders.set(windowId, holderWebContentsId);
    }
    const holderId = this.windowPortHolders.get(windowId);
    const targetKey = this.shardKeyForWindowContext(windowId);
    const target = this.ensureShard(targetKey);

    const previousKey = this.windowPortShard.get(windowId);
    if (previousKey !== undefined && previousKey !== targetKey) {
      const previous = this.shards.get(previousKey);
      if (previous) {
        const stalePending = previous.pendingMessagePorts.get(windowId);
        if (stalePending && stalePending !== port) {
          try {
            stalePending.close();
          } catch {
            // ignore
          }
        }
        previous.pendingMessagePorts.delete(windowId);
        previous.send({ type: "disconnect-port", windowId });
      }
    }
    this.windowPortShard.set(windowId, targetKey);

    const existingPending = target.pendingMessagePorts.get(windowId);
    if (existingPending && existingPending !== port) {
      try {
        existingPending.close();
      } catch {
        // ignore
      }
      target.pendingMessagePorts.delete(windowId);
    }

    if (!target.lifecycle.child) {
      console.warn("[PtyClient] Cannot connect MessagePort - host not running, will retry");
      target.pendingMessagePorts.set(windowId, port);
      return;
    }

    try {
      target.lifecycle.child.postMessage(
        { type: "connect-port", windowId, holderWebContentsId: holderId },
        [port]
      );
      if (process.env.DAINTREE_VERBOSE) {
        console.log(`[PtyClient] MessagePort forwarded to Pty Host for window ${windowId}`);
      }
      // Re-send project context for this window (handles page reload case where
      // disconnectWindow in the host clears windowProjectMap on port-replace).
      // The target IS the owner of this window's project, so the pool-warming
      // projectPath is included.
      const ctx = this.windowProjectContexts.get(windowId);
      if (ctx) {
        if (ctx.mode === "switch" && ctx.projectId !== null) {
          target.send({
            type: "project-switch",
            windowId,
            projectId: ctx.projectId,
            ...(ctx.projectPath ? { projectPath: ctx.projectPath } : {}),
          });
        } else {
          target.send({
            type: "set-active-project",
            windowId,
            projectId: ctx.projectId,
            ...(ctx.projectPath ? { projectPath: ctx.projectPath } : {}),
          });
        }
      }
      // Re-send the focused terminal too: the host clears windowFocusedTerminalMap
      // on port-replace, and the renderer won't re-fire without a focus change.
      const focusedId = this.windowFocusedTerminals.get(windowId);
      if (focusedId !== undefined) {
        target.send({ type: "set-focused-terminal", windowId, id: focusedId });
      }
    } catch (error) {
      console.error("[PtyClient] Failed to forward MessagePort to Pty Host:", error);
      target.pendingMessagePorts.set(windowId, port);
    }
  }

  /**
   * Forward a dedicated worker-ingest MessagePort (issue #10960) to the shard
   * that owns the terminal — routed by terminal, not by window, so PTY-fabric
   * placement stays correct when a window views terminals on another shard.
   * No pending-port queue across host restarts: the renderer's engage timeout
   * falls back and re-requests lazily, so an undeliverable port just closes.
   */
  connectTerminalMessagePort(windowId: number, terminalId: string, port: MessagePortMain): void {
    const shard = this.shardForTerminal(terminalId);
    if (!shard.lifecycle.child) {
      try {
        port.close();
      } catch {
        // ignore
      }
      return;
    }
    try {
      shard.lifecycle.child.postMessage(
        { type: "connect-terminal-port", windowId, id: terminalId },
        [port]
      );
    } catch (error) {
      console.error("[PtyClient] Failed to forward worker-ingest MessagePort to Pty Host:", error);
      try {
        port.close();
      } catch {
        // ignore
      }
    }
  }

  /** Tear down one dedicated worker-ingest port on the owning shard. */
  disconnectTerminalMessagePort(windowId: number, terminalId: string): void {
    this.shardForTerminal(terminalId).send({
      type: "disconnect-terminal-port",
      windowId,
      id: terminalId,
    });
  }

  /**
   * A view of `windowId` died (#18367). The shard holding the window's port
   * answers the queries that view held, if the port was its.
   */
  noteRendererGone(windowId: number, webContentsId: number): void {
    const portKey = this.windowPortShard.get(windowId);
    (this.shards.get(portKey ?? DEFAULT_SHARD_KEY) ?? this.defaultShard).send({
      type: "renderer-gone",
      windowId,
      webContentsId,
    });
  }

  /** Notify the owning shard that a window's MessagePort should be disconnected */
  disconnectMessagePort(windowId: number): void {
    for (const shard of this.shards.values()) {
      shard.pendingMessagePorts.delete(windowId);
    }
    const portKey = this.windowPortShard.get(windowId);
    this.windowPortShard.delete(windowId);
    this.windowProjectContexts.delete(windowId);
    this.windowFocusedTerminals.delete(windowId);
    this.windowPortHolders.delete(windowId);
    (this.shards.get(portKey ?? DEFAULT_SHARD_KEY) ?? this.defaultShard).send({
      type: "disconnect-port",
      windowId,
    });
    this.scheduleIdleSweep();
  }

  private resolveKeySequence(key: string): string | null {
    const normalizedKey = key.trim().toLowerCase();
    if (!normalizedKey) return null;
    if (normalizedKey.length > 64) return null;

    const simpleMap: Record<string, string> = {
      enter: "\r",
      return: "\r",
      tab: "\t",
      "shift+tab": "\x1b[Z",
      esc: "\x1b",
      escape: "\x1b",
      backspace: "",
      delete: "\x1b[3~",
      insert: "\x1b[2~",
      home: "\x1b[H",
      end: "\x1b[F",
      pageup: "\x1b[5~",
      pagedown: "\x1b[6~",
      up: "\x1b[A",
      down: "\x1b[B",
      right: "\x1b[C",
      left: "\x1b[D",
    };

    if (simpleMap[normalizedKey]) return simpleMap[normalizedKey];

    const ctrlMatch = normalizedKey.match(/^ctrl\+([a-z])$/);
    if (ctrlMatch) {
      const char = ctrlMatch[1].toUpperCase();
      return String.fromCharCode(char.charCodeAt(0) - 64);
    }

    const altMatch = normalizedKey.match(/^alt\+(.+)$/);
    if (altMatch) {
      const rest = this.resolveKeySequence(altMatch[1]);
      if (!rest) return null;
      return `\x1b${rest}`;
    }

    if (normalizedKey.length === 1) return normalizedKey;

    return null;
  }

  spawn(id: string, options: PtyClientSpawnOptions): void {
    if (!this.pendingSpawns.has(id) && this.pendingSpawns.size >= this.MAX_PENDING_SPAWNS) {
      logWarn(
        `[PtyClient] spawn rejected — pendingSpawns at cap (${this.MAX_PENDING_SPAWNS}), id=${id}`
      );
      const result: SpawnResult = {
        success: false,
        id,
        error: {
          code: "PENDING_SPAWNS_CAPPED",
          message: `Too many pending terminal spawns (cap ${this.MAX_PENDING_SPAWNS}); close some terminals and try again.`,
        },
      };
      this.emit("spawn-result", id, result);
      return;
    }

    const { projectId: requestedProjectId, ...placeless } = options;
    const normalizedProjectId =
      typeof requestedProjectId === "string" && requestedProjectId.trim()
        ? requestedProjectId
        : undefined;
    // A spawn that names no project takes the active one, for callers that
    // never name one; one placed in none on purpose never does.
    const unplaced = requestedProjectId === null;
    const resolvedProjectId =
      normalizedProjectId ?? (unplaced ? undefined : (this.activeProjectId ?? undefined));
    // Every launch path ends here: a project still awaiting its clone has no
    // folder, and the pty-host would quietly fall back to another cwd (#16352).
    // Only a named project is checked: a spawn naming none isn't asking for
    // that project's folder, and every launch into a project names it.
    if (isCheckoutPendingProject(normalizedProjectId)) {
      const result: SpawnResult = {
        success: false,
        id,
        error: {
          code: "PROJECT_NOT_READY",
          message: "This project is still being cloned. Wait for the clone to finish.",
        },
      };
      this.emit("spawn-result", id, result);
      return;
    }
    // Every launch path ends here too: this CLI's files are being replaced (#18599).
    if (isAgentLaunchHeld(options.launchAgentId)) {
      const result: SpawnResult = {
        success: false,
        id,
        error: {
          code: "AGENT_UPDATING",
          message: "This agent's CLI is being updated. Try again once the update finishes.",
        },
      };
      this.emit("spawn-result", id, result);
      return;
    }
    // Stored for crash replay as sent, so a replay can't take whichever
    // project is active by then either.
    const projectResolvedOptions: PtyHostSpawnOptions =
      resolvedProjectId !== undefined
        ? { ...placeless, projectId: resolvedProjectId }
        : unplaced
          ? { ...placeless, unplaced: true }
          : placeless;
    // Mint the launch generation here — every spawn (fresh, restart, resume)
    // funnels through this method, so the ledger sees each incarnation exactly
    // once. The pty-host adopts the stamped generation and echoes it on exits
    // and session captures, which is what lets close/journal events reject
    // stale or duplicate completions instead of relying on timing.
    const generation = getLifecycleLedger().recordLaunch(
      id,
      ledgerFactsFromSpawnOptions(projectResolvedOptions)
    );
    if (projectResolvedOptions.restore === true && !this.restoreGenerations.has(id)) {
      this.restoreGenerations.set(id, generation);
    }
    this.restartExitSuppression.delete(id);
    const resolvedOptions: PtyHostSpawnOptions = {
      ...projectResolvedOptions,
      launchGeneration: generation,
    };

    // Placement: the terminal is admitted to its project's shard (the default
    // shard with the fabric off, for projectless terminals, and for projects
    // pinned by cap overflow / crash migration). Ownership is recorded before
    // the send so events and per-terminal requests route consistently.
    const shard = this.ensureShardForProject(resolvedProjectId);
    const previousOwner = this.terminalOwners.get(id);
    const replacesPreserved = previousOwner !== undefined && !this.pendingSpawns.has(id);
    this.terminalOwners.set(id, shard.key);
    // A duplicate still awaiting its answer keeps the entry it displaced — that
    // is the terminal actually running, not the attempt queued behind it.
    const displaced = this.displacedSpawns.get(id)?.entry ?? this.pendingSpawns.get(id);
    if (displaced) {
      this.displacedSpawns.set(id, { byGeneration: generation, entry: displaced });
    } else {
      this.displacedSpawns.delete(id);
    }
    this.pendingSpawns.set(id, resolvedOptions);
    this.recovery.sendSpawnWithPostInput(shard, id, resolvedOptions);
    // The preserved entry left on another shard no longer holds it (#16811).
    if (replacesPreserved && previousOwner !== shard.key) this.scheduleIdleSweep();
  }

  /**
   * Put back the entry a spawn displaced when the host refused that spawn
   * because the id is still live. Runs after the router has already dropped the
   * refused spawn's own entry; any other outcome just forgets the displaced one.
   * A later generation resolving means a crash replay superseded the refused
   * spawn, which retires the record too.
   */
  private settleDisplacedSpawn(id: string, result: SpawnResult): void {
    const displaced = this.displacedSpawns.get(id);
    const generation = result.launchGeneration;
    if (!displaced || generation === undefined || generation < displaced.byGeneration) return;
    this.displacedSpawns.delete(id);
    if (
      generation === displaced.byGeneration &&
      !result.success &&
      result.error?.code === "TERMINAL_ALREADY_LIVE" &&
      !this.pendingSpawns.has(id)
    ) {
      this.pendingSpawns.set(id, displaced.entry);
    }
  }

  /**
   * Raw plugin-PTY lane (#11300). These four bypass every terminal concern this
   * class otherwise owns — no project shard placement, no terminal-owner entry,
   * no lifecycle ledger, no pendingSpawns cap, no DAINTREE_* metadata stamping.
   * A plugin's interactive process is not a terminal panel; it rides the default
   * shard purely to reuse the pty-host's crash isolation and native-module
   * rebuild machinery.
   *
   * Like {@link spawn}, `spawnPluginPty` is void — the outcome arrives as a
   * `"plugin-pty"` event, so the caller must attach its listener BEFORE calling
   * and filter by `(id, generation)`.
   */
  spawnPluginPty(id: string, generation: number, options: PluginPtyHostSpawnOptions): void {
    this.defaultShard.send({ type: "plugin-pty-spawn", id, generation, options });
  }

  writePluginPty(id: string, generation: number, data: string): void {
    this.defaultShard.send({ type: "plugin-pty-write", id, generation, data });
  }

  resizePluginPty(id: string, generation: number, cols: number, rows: number): void {
    this.defaultShard.send({ type: "plugin-pty-resize", id, generation, cols, rows });
  }

  killPluginPty(id: string, generation: number, signal: "SIGTERM" | "SIGKILL"): void {
    this.defaultShard.send({ type: "plugin-pty-kill", id, generation, signal });
  }

  /**
   * `inputOwner` marks the bytes as an assistant's (#16094), for that
   * assistant's next check. `writer` names who sent them to anyone observing
   * input (#18528): by default the assistant they are owned by, and nobody when
   * no one owns them.
   */
  write(
    id: string,
    data: string,
    traceId?: string,
    inputOwner?: string,
    writer: TerminalInputWriter | undefined = ownedInputWriter(inputOwner)
  ): void {
    this.shardForTerminal(id).send({
      type: "write",
      id,
      data,
      traceId,
      ...(inputOwner !== undefined ? { inputOwner } : {}),
      ...(writer !== undefined ? { writer } : {}),
    });
    const answer = terminalAnswerOf(data);
    if (answer !== null) this.emit("terminal-input", id, { answer } satisfies TerminalInputNotice);
  }

  /**
   * Rewrites submissions to terminals armed with a When done choice (#16171),
   * so every prompt any caller sends one carries its own fresh code. Installed
   * only while a terminal is armed.
   */
  setSubmitDecorator(decorator: PtySubmitDecorator | null): void {
    this.submitDecorator = decorator;
  }

  /**
   * `promptAsWritten` is the text as its caller wrote it, before Daintree added
   * anything of its own (a provenance stamp), for the run's first-prompt record
   * (#15521). Absent, it is `text` without the handback instruction for
   * `handbackCode`. `null` marks a submission that is nobody's prompt.
   *
   * `handbackInstruction` is `run` when `text` already carries the instruction
   * that offers `needs-you`; such a submission is never decorated again.
   *
   * `promptOwner` names the assistant whose prompt a guarded line carries
   * (#16187); the host files it as that assistant's prompt input once written.
   *
   * `writer` is as in {@link write}.
   */
  submit(
    id: string,
    text: string,
    submissionToken?: string,
    handbackCode?: string,
    guard?: TerminalSubmitGuard,
    imagePaths?: readonly string[],
    promptAsWritten?: string | null,
    handbackInstruction?: "run",
    promptOwner?: string,
    writer: TerminalInputWriter | undefined = ownedInputWriter(promptOwner)
  ): void {
    if (handbackInstruction === undefined && this.submitDecorator !== null) {
      const armed = this.submitDecorator(id, text, handbackCode);
      if (armed !== null) {
        // The first-prompt record is the caller's text, before either
        // instruction; null still marks a send that is nobody's prompt.
        if (promptAsWritten === undefined) {
          promptAsWritten =
            handbackCode !== undefined ? withoutHandbackInstruction(text, handbackCode) : text;
        }
        text = armed.text;
        handbackCode = armed.handbackCode;
        handbackInstruction = armed.handbackInstruction;
      }
    }
    const firstPrompt = this.firstPromptCandidate(id, text, handbackCode, promptAsWritten);
    this.shardForTerminal(id).send({
      type: "submit",
      id,
      text,
      submissionToken,
      handbackCode,
      ...(handbackCode !== undefined && handbackInstruction === "run"
        ? { handbackInstruction }
        : {}),
      ...(guard !== undefined ? { guard } : {}),
      ...(imagePaths !== undefined && imagePaths.length > 0 ? { imagePaths: [...imagePaths] } : {}),
      ...(firstPrompt !== undefined ? { firstPrompt } : {}),
      ...(promptOwner !== undefined ? { promptOwner } : {}),
      ...(writer !== undefined ? { writer } : {}),
    });
    // A guarded submission is Daintree waking an idle agent, not anyone
    // answering it, and the host may yet refuse it. A line guarded only
    // against a choice dialog is still its caller's own (#16209).
    if (guard === undefined || guard === "no-choice-dialog") {
      this.emit("terminal-input", id, { answer: "submit" } satisfies TerminalInputNotice);
    }
  }

  /**
   * What a submit offers as its run's first prompt (#15521), held by the host
   * until the submission's Enter is written. Nothing once the run has one: the
   * check reads the spawn entry of the incarnation running now, so a send to
   * any terminal with a record costs that lookup and nothing more.
   */
  private firstPromptCandidate(
    id: string,
    text: string,
    handbackCode: string | undefined,
    promptAsWritten: string | null | undefined
  ): FirstPromptCandidate | undefined {
    if (promptAsWritten === null) return undefined;
    // While a duplicate spawn awaits its answer, the one it displaced is running.
    const live = this.displacedSpawns.get(id)?.entry ?? this.pendingSpawns.get(id);
    if (!takesFirstSend(live)) return undefined;
    const asWritten =
      promptAsWritten ??
      (handbackCode !== undefined ? withoutHandbackInstruction(text, handbackCode) : text);
    const record = buildFirstPrompt(asWritten, "send", 0);
    if (!record) return undefined;
    return { text: record.text, ...(record.truncated && { truncated: true as const }) };
  }

  /**
   * A first-prompt candidate's Enter was written (#15521). The first one the
   * run still has no record for becomes it; any other, including one written
   * to a predecessor after a respawn, is dropped.
   */
  private acceptFirstPrompt(
    id: string,
    launchGeneration: number | undefined,
    firstPrompt: TerminalFirstPrompt
  ): void {
    if (launchGeneration === undefined) return;
    const displaced = this.displacedSpawns.get(id)?.entry;
    const entry =
      displaced?.launchGeneration === launchGeneration ? displaced : this.pendingSpawns.get(id);
    if (entry?.launchGeneration !== launchGeneration || !takesFirstSend(entry)) return;
    const record = sanitizeFirstPrompt(firstPrompt);
    if (record?.via !== "send") return;
    // Claimed on the entry itself, so everything that keeps, restores or
    // replays the entry keeps the claim with it.
    entry.hasFirstPrompt = true;
    // The owner is the claimed run's, not a duplicate spawn's still pending.
    this.emit("first-prompt", id, record, entry.projectId);
  }

  /**
   * Withdraw a guarded submission this client queued (#12491): dropped if it
   * has not reached the lane, its Enter abandoned if its body already has.
   */
  withdrawGuardedSubmission(id: string, submissionToken: string): void {
    this.shardForTerminal(id).send({ type: "withdraw-submission", id, submissionToken });
  }

  /**
   * Stage text into a terminal's input without submitting it (no Enter). The
   * no-execute counterpart to {@link submit}; see {@link TerminalProcess.stage}.
   */
  stage(id: string, text: string, writer?: TerminalInputWriter): void {
    this.shardForTerminal(id).send({
      type: "stage",
      id,
      text,
      ...(writer !== undefined ? { writer } : {}),
    });
  }

  sendKey(id: string, key: string, writer?: TerminalInputWriter): void {
    const sequence = this.resolveKeySequence(key);
    if (!sequence) {
      console.warn(`[PtyClient] Ignoring unknown key sequence: ${key}`);
      return;
    }
    this.write(id, sequence, undefined, undefined, writer);
  }

  /**
   * Fan out a double-Escape to each terminal. The per-PTY inter-escape
   * delay is scheduled inside the PTY host utility process so the 50ms
   * gap survives main-process IPC jitter (which can otherwise collapse two
   * sub-10ms writes into a single Meta-Escape).
   */
  batchDoubleEscape(
    ids: string[],
    inputOwner?: string,
    writer: TerminalInputWriter | undefined = ownedInputWriter(inputOwner)
  ): void {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const validIds = ids.filter((id) => typeof id === "string" && id.length > 0);
    if (validIds.length === 0) return;
    for (const [shard, shardIds] of this.groupByOwnerShard(validIds)) {
      shard.send({
        type: "batch-double-escape",
        ids: shardIds,
        ...(inputOwner !== undefined ? { inputOwner } : {}),
        ...(writer !== undefined ? { writer } : {}),
      });
    }
    // Escape declines an approval, as a single one sent by name does.
    for (const id of validIds) {
      this.emit("terminal-input", id, { answer: "key" } satisfies TerminalInputNotice);
    }
  }

  /**
   * Fan one data payload to every id in a single per-shard pty-host message.
   * Used by fleet broadcast: every keystroke becomes one main→host message per
   * shard instead of N renderer→main IPC hops, cutting fan-out latency on
   * large fleets.
   */
  broadcastWrite(
    ids: string[],
    data: string,
    reportSuccess = false,
    writer?: TerminalInputWriter
  ): void {
    if (!Array.isArray(ids) || ids.length === 0 || typeof data !== "string" || data.length === 0)
      return;
    const validIds = ids.filter((id) => typeof id === "string" && id.length > 0);
    if (validIds.length === 0) return;
    for (const [shard, shardIds] of this.groupByOwnerShard(validIds)) {
      shard.send({
        type: "broadcast-write",
        ids: shardIds,
        data,
        reportSuccess,
        ...(writer !== undefined ? { writer } : {}),
      });
    }
    const answer = terminalAnswerOf(data);
    if (answer === null) return;
    for (const id of validIds) {
      this.emit("terminal-input", id, { answer } satisfies TerminalInputNotice);
    }
  }

  private groupByOwnerShard(ids: readonly string[]): Map<PtyShard, string[]> {
    const groups = new Map<PtyShard, string[]>();
    for (const id of ids) {
      const shard = this.shardForTerminal(id);
      const list = groups.get(shard);
      if (list) {
        list.push(id);
      } else {
        groups.set(shard, [id]);
      }
    }
    return groups;
  }

  resize(id: string, cols: number, rows: number): void {
    this.shardForTerminal(id).send({ type: "resize", id, cols, rows });
  }

  suppressExitForRestart(id: string): void {
    if (this.pendingSpawns.has(id)) this.restartExitSuppression.add(id);
  }

  consumeRestartExitSuppression(id: string): boolean {
    return this.restartExitSuppression.delete(id);
  }

  kill(id: string, reason?: string, options?: { escalationDelayMs?: number }): void {
    getTrashedPidTracker().removeTrashed(id);
    const wasKnown = this.pendingSpawns.has(id);
    this.pendingSpawns.delete(id);
    this.displacedSpawns.delete(id);
    this.ipcDataMirrorIds.delete(id);
    this.ipcDataMirrorExplicit.delete(id);
    this.ipcDataMirrorLeases.delete(id);

    // Only track pendingKillCount for ids we've seen locally. An "exit"
    // decrement only arrives for terminals the host actually owned, so
    // tracking kills for unknown ids would leak cap slots permanently.
    //
    // Cap is SOFT: the primary defense against unbounded growth is the
    // clear-on-respawn in respawnPending(). Skipping tracking at cap would
    // allow a late "exit" for this id to hit the exit handler's else branch
    // and incorrectly delete a re-spawned entry for the same id (supported
    // by the hydration flow via `requestedId`). So at cap we log a warning
    // for observability but still track.
    if (wasKnown) {
      const current = this.pendingKillCount.get(id);
      if (current === undefined && this.pendingKillCount.size >= this.MAX_PENDING_KILLS) {
        logWarn(
          `[PtyClient] pendingKillCount exceeds soft cap (${this.MAX_PENDING_KILLS}), id=${id}`
        );
      }
      this.pendingKillCount.set(id, (current ?? 0) + 1);
    }
    // Always send the kill IPC. The host-side handler kills the terminal if
    // it exists and removes any persisted session state for the id.
    this.shardForTerminal(id).send({
      type: "kill",
      id,
      reason,
      escalationDelayMs: options?.escalationDelayMs,
    });
    // An entry kept for a preserved exit has no exit left to come, and this
    // kill removes it, so it stops holding its shard here (#16811).
    if (this.releaseTerminalOwner(id)) this.scheduleIdleSweep();
  }

  /** Check if a terminal exists (based on local tracking) */
  hasTerminal(id: string): boolean {
    return this.pendingSpawns.has(id);
  }

  /**
   * Whether a terminal launched under `id` has ended and the host kept nothing
   * of it. False for one that is running, in the trash, or exited with its final
   * screen kept, and for an id nothing was ever launched under.
   */
  isTerminalGone(id: string): boolean {
    if (this.pendingSpawns.has(id)) return false;
    if (getLifecycleLedger().currentGeneration(id) === undefined) return false;
    return !this.terminalOwners.has(id);
  }

  /** Every terminal id main is tracking, for a snapshot taken before a bulk close. */
  getTrackedTerminalIds(): string[] {
    return [...this.pendingSpawns.keys()];
  }

  /**
   * The launch generation of the incarnation main is tracking under `id`, or
   * null for an unknown terminal. Lets a caller holding authority over one
   * incarnation tell a result for it apart from one for a successor (#12490).
   */
  getLaunchGeneration(id: string): number | null {
    return this.pendingSpawns.get(id)?.launchGeneration ?? null;
  }

  /**
   * The generation of the first run a hydrate's restore of a saved pane started
   * under `id` in this process, or null (#18318). Minted here, so a crash
   * replay, a duplicate or a respawn under the id never takes its place.
   */
  getRestoreGeneration(id: string): number | null {
    return this.restoreGenerations.get(id) ?? null;
  }

  /**
   * The launch generation of the incarnation running under `id`, as far as main
   * can tell: while a duplicate spawn awaits the host's answer, the one it
   * displaced, which is still running — the host refuses a spawn over a live
   * id, and that one is put back. Null for an unknown terminal.
   */
  getLiveGeneration(id: string): number | null {
    return (
      this.displacedSpawns.get(id)?.entry.launchGeneration ??
      this.pendingSpawns.get(id)?.launchGeneration ??
      null
    );
  }

  /**
   * Whether `generation` is the incarnation running under `id`: the one main
   * tracks, or one a duplicate spawn still awaiting the host's answer has
   * displaced (see `getLiveGeneration`).
   */
  isLiveGeneration(id: string, generation: number): boolean {
    return (
      this.pendingSpawns.get(id)?.launchGeneration === generation ||
      this.displacedSpawns.get(id)?.entry.launchGeneration === generation
    );
  }

  /**
   * Owning project of a terminal, from the locally tracked spawn options
   * (spawn() resolves a missing projectId from the active project context).
   * Null for unknown terminals — callers fall back to unscoped delivery.
   */
  getTerminalProjectId(id: string): string | null {
    // The running incarnation's, while a duplicate awaits the host's answer:
    // its output, input and lease are still that project's (#17926).
    const projectId = (this.displacedSpawns.get(id)?.entry ?? this.pendingSpawns.get(id))
      ?.projectId;
    return typeof projectId === "string" && projectId.length > 0 ? projectId : null;
  }

  /** Whether main holds `id`'s spawn record as one placed in no project on purpose (#17926). */
  isUnplacedTerminal(id: string): boolean {
    // A duplicate still awaiting the host's answer doesn't speak for the
    // terminal it would displace, which may still be running in a project.
    const displaced = this.displacedSpawns.get(id)?.entry;
    return (
      this.pendingSpawns.get(id)?.unplaced === true &&
      (displaced === undefined || displaced.unplaced === true)
    );
  }

  /**
   * The routing facts the terminal under `id` was launched with, read off its
   * cached spawn options for the lifecycle observer (#13814). Explicit fields
   * only — never the command, cwd, env or title. `null` once the record is
   * gone, which a natural exit does before its event is emitted.
   */
  getTerminalLaunchAttribution(id: string): TerminalLaunchAttribution | null {
    const options = this.pendingSpawns.get(id);
    if (!options) return null;
    return {
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      kind: options.kind,
      launchAgentId: options.launchAgentId,
      pluginPanelKindId: options.pluginPanelKindId,
      launchGeneration: options.launchGeneration,
      isAssistantTerminal: options.isAssistantTerminal,
    };
  }

  /**
   * Whether the terminal running under `id` backs the Daintree Assistant, from
   * the stamp sealed onto its spawn options. Read locally so a write path can
   * refuse the assistant without a host query, which resolves `null` on a
   * timeout and would leave the answer unknown. While a duplicate spawn awaits
   * the host's answer, the one it displaced is still running and still counts
   * (see `getLiveGeneration`).
   */
  isAssistantTerminal(id: string): boolean {
    return (
      this.pendingSpawns.get(id)?.isAssistantTerminal === true ||
      this.displacedSpawns.get(id)?.entry.isAssistantTerminal === true
    );
  }

  /**
   * Workspaces that currently own at least one tracked terminal (#12320).
   *
   * The open-window manifest needs this because a project's agents outlive its
   * renderer: `evictStaleViews` destroys the view, the PTYs keep running, and
   * the project then appears in no `ProjectViewManager` at all. Building the
   * manifest from views alone would silently drop exactly the long-running
   * projects a relaunch most needs to bring back.
   *
   * Synchronous and local by design — it reads the same `pendingSpawns` map
   * `getTerminalProjectId` does. The manifest is written from the shutdown
   * chain's synchronous prefix, where an async round trip to the pty-host has
   * no chance to answer before the process ends.
   */
  getLiveWorkspaceIds(): Set<string> {
    const ids = new Set<string>();
    for (const options of this.pendingSpawns.values()) {
      const projectId = options?.projectId;
      // A throwaway run (#14445) is no workspace to bring back.
      if (
        typeof projectId === "string" &&
        projectId.length > 0 &&
        !isHostThrowawayWorkspaceId(projectId)
      ) {
        ids.add(projectId);
      }
    }
    return ids;
  }

  trash(id: string): void {
    void getTrashedPidTracker()
      .persistTrashed(id, this.terminalPids.get(id))
      .catch((err) => {
        console.warn("[PtyClient] persistTrashed failed:", err);
      });
    this.shardForTerminal(id).send({ type: "trash", id });
  }

  /** Restore terminal from trash. Returns true if terminal was tracked. */
  restore(id: string): boolean {
    getTrashedPidTracker().removeTrashed(id);
    const wasTracked = this.pendingSpawns.has(id);
    this.shardForTerminal(id).send({ type: "restore", id });
    return wasTracked;
  }

  setActivityTier(id: string, tier: PtyHostActivityTier, pollingIntervalMs?: number): void {
    this.shardForTerminal(id).send({ type: "set-activity-tier", id, tier, pollingIntervalMs });
  }

  /**
   * Report the UI-focused terminal for a window so the host's per-window
   * PortQueueManager/PortBatcher can prioritize it. Cached per window for replay
   * on port reconnect and host restart. Routed to the shard holding the
   * window's port — the focused terminal lives on the window's active project,
   * which is that shard by construction. Fire-and-forget — a dropped send only
   * loses prioritization until the next focus change or replay.
   */
  setFocusedTerminal(windowId: number, id: string | null): void {
    this.windowFocusedTerminals.set(windowId, id);
    this.shardForWindow(windowId).send({ type: "set-focused-terminal", windowId, id });
  }

  /**
   * Tell every shard which projects currently have a view holding no
   * MessagePort (#12557) — a cached duplicate, or one mid-transport-handoff. A
   * window's single connection follows whichever view is active, so the
   * project-scoped IPC fallback is the only transport those views have, and the
   * host suppresses that fallback the moment any window's batcher accepts the
   * chunk. Only Main can see which views hold a port, so it pushes the set here
   * whenever that changes.
   *
   * Sent to every shard, not the owning one: a project's terminals can be
   * spread across shards, and a shard holding one of them must not suppress the
   * fallback because it happens not to host that view's active project.
   */
  setFallbackEligibleProjects(projectIds: string[]): void {
    this.fallbackEligibleProjects = [...projectIds];
    for (const shard of this.shards.values()) {
      shard.send({
        type: "set-fallback-eligible-projects",
        projectIds: this.fallbackEligibleProjects,
      });
    }
  }

  /**
   * Tell every shard which projects have only views that may be CDP-frozen
   * (#17038). While no window shows such a project, the host stops copying its
   * plain terminals' output to views that cannot read it, and their panes
   * repaint from the host mirror when they return. Sent to every shard for the
   * same reason as {@link setFallbackEligibleProjects}.
   */
  setFrozenViewProjects(projectIds: string[]): void {
    this.frozenViewProjects = [...projectIds];
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-frozen-view-projects", projectIds: this.frozenViewProjects });
    }
  }

  /**
   * Tell every shard which projects have only cached views (#18365). While no
   * window shows such a project, the host stops copying its plain terminals'
   * output to them, and their panes repaint from the host mirror when they
   * return. Sent to every shard for the same reason as
   * {@link setFallbackEligibleProjects}.
   */
  setCachedViewProjects(projectIds: string[]): void {
    this.cachedViewProjects = [...projectIds];
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-cached-view-projects", projectIds: this.cachedViewProjects });
    }
  }

  /**
   * The drive leases a remote client is party to: input and resizes arriving on
   * any port but the holder's are dropped for their terminals, so the driver is
   * the only one typing and its grid is the one the PTY keeps. An authoritative
   * replace, sent to every shard because a project's terminals can span them.
   */
  setDriveLeases(leases: PtyHostDriveLease[]): void {
    this.driveLeases = leases.map((lease) => ({ ...lease }));
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-drive-leases", leases: this.driveLeases });
    }
  }

  setResourceMonitoring(enabled: boolean): void {
    this.resourceMonitoringEnabled = enabled;
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-resource-monitoring", enabled });
    }
  }

  setResourceProfile(profile: ResourceProfile): void {
    this.lastResourceProfile = profile;
    // The profile resets the host's process-tree cadence to its baseline; a
    // stale explicit interval must not be replayed over it after a restart.
    this.lastProcessTreePollIntervalMs = null;
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-resource-profile", profile });
    }
  }

  setPowerPolicy(level: PowerPolicyLevel, observationLevel: PowerPolicyLevel): void {
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-power-policy", level, observationLevel });
    }
  }

  setProcessTreePollInterval(ms: number): void {
    this.lastProcessTreePollIntervalMs = ms;
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-process-tree-poll-interval", ms });
    }
  }

  /**
   * Enable/disable IPC data mirroring for a terminal.
   * When enabled, PTY data is always sent via IPC in addition to SharedArrayBuffer,
   * allowing main-process consumers (like UrlDetector for dev preview) to receive data events.
   */
  setIpcDataMirror(id: string, enabled: boolean): void {
    if (enabled) {
      this.ipcDataMirrorExplicit.add(id);
    } else {
      this.ipcDataMirrorExplicit.delete(id);
    }
    this.syncIpcDataMirror(id);
  }

  /**
   * Mirror a terminal to Main for as long as the caller holds the lease. Leases
   * and {@link setIpcDataMirror} stack: the mirror stays on while anyone still
   * wants it, so a short-lived viewer can never switch off a dev preview's copy.
   */
  acquireIpcDataMirror(id: string): () => void {
    const lease = {};
    let held = this.ipcDataMirrorLeases.get(id);
    if (!held) {
      held = new Set();
      this.ipcDataMirrorLeases.set(id, held);
    }
    held.add(lease);
    this.syncIpcDataMirror(id);
    return () => {
      // A kill drops the terminal's leases; one taken out before it must not
      // release a lease taken out since, on the terminal's next incarnation.
      const current = this.ipcDataMirrorLeases.get(id);
      if (!current?.delete(lease)) return;
      if (current.size === 0) this.ipcDataMirrorLeases.delete(id);
      this.syncIpcDataMirror(id);
    };
  }

  private syncIpcDataMirror(id: string): void {
    const enabled = this.ipcDataMirrorExplicit.has(id) || this.ipcDataMirrorLeases.has(id);
    if (enabled === this.ipcDataMirrorIds.has(id)) return;
    if (enabled) this.ipcDataMirrorIds.add(id);
    else this.ipcDataMirrorIds.delete(id);
    this.shardForTerminal(id).send({ type: "set-ipc-data-mirror", id, enabled });
  }

  private syncProjectContextToShard(shard: PtyShard, skipWindowIds?: ReadonlySet<number>): void {
    if (!shard.lifecycle.child) {
      shard.shouldResyncProjectContext = true;
      return;
    }

    for (const [windowId, ctx] of this.windowProjectContexts) {
      if (skipWindowIds?.has(windowId)) {
        continue;
      }
      // Only the shard that owns a window's project receives the projectPath:
      // the path triggers a pool drain/warm in the host, and a non-owning
      // shard warming its pool to another project's root is pure churn. The
      // bare context still lands so the shard's per-window data filter and
      // tier recompute stay correct.
      const includePath =
        ctx.projectPath !== undefined &&
        (!this.fabricEnabled || this.peekPlacementKey(ctx.projectId) === shard.key);
      if (ctx.mode === "switch" && ctx.projectId !== null) {
        shard.send({
          type: "project-switch",
          windowId,
          projectId: ctx.projectId,
          ...(includePath ? { projectPath: ctx.projectPath } : {}),
        });
      } else {
        shard.send({
          type: "set-active-project",
          windowId,
          projectId: ctx.projectId,
          ...(includePath ? { projectPath: ctx.projectPath } : {}),
        });
      }
    }

    // Replay per-window focused terminals on host restart. Windows with a
    // pending port replay via connectMessagePort instead, so skip them here to
    // avoid a duplicate send.
    for (const [windowId, focusedId] of this.windowFocusedTerminals) {
      if (skipWindowIds?.has(windowId)) continue;
      shard.send({ type: "set-focused-terminal", windowId, id: focusedId });
    }
  }

  /**
   * The project most recently marked active (across windows). Used by host-side
   * consumers — e.g. `PluginService.sendToActiveAgent` — to scope active-agent
   * resolution to the project the user is currently in.
   */
  getActiveProjectId(): string | null {
    return this.activeProjectId;
  }

  setActiveProject(
    windowId: number,
    projectId: string | null,
    projectPath?: string,
    panelCwds?: string[],
    projectEnv?: Record<string, string> | null
  ): void {
    this.activeProjectId = projectId;
    // panelCwds / projectEnv are transient warm hints for the first send only —
    // they are NOT stored in windowProjectContexts. A host restart replays via
    // syncProjectContextToShard against a freshly-empty pool with no pending
    // restore spawns, so re-warming saved panel cwds (or refiring the env hash)
    // would be wasted work.
    this.windowProjectContexts.set(windowId, { projectId, projectPath, mode: "active" });

    // Activating a project materializes its shard so the pool warm below runs
    // in the process the project's terminals will spawn in.
    const shard = this.ensureShardForProject(projectId);

    if (!shard.lifecycle.child) {
      shard.shouldResyncProjectContext = true;
      this.rerouteWindowPortIfNeeded(windowId);
      this.scheduleIdleSweep();
      return;
    }

    shard.send({
      type: "set-active-project",
      windowId,
      projectId,
      ...(projectPath ? { projectPath } : {}),
      ...(panelCwds && panelCwds.length > 0 ? { panelCwds } : {}),
      ...(projectEnv ? { projectEnv } : {}),
    });
    this.rerouteWindowPortIfNeeded(windowId);
    this.scheduleIdleSweep();
  }

  /**
   * Register the project context for an auxiliary renderer connection (a
   * paint-fabric surface view's synthetic connection id) WITHOUT the
   * window-activation side effects of setActiveProject: no global
   * active-project change, no pool warming — the owning window already did
   * both. The context is what connectMessagePort uses to derive the owning
   * shard and what it replays to the host after a port replace, so it must be
   * registered before the surface's port connects.
   */
  registerAuxConnectionContext(
    connectionId: number,
    projectId: string | null,
    projectPath?: string
  ): void {
    this.windowProjectContexts.set(connectionId, { projectId, projectPath, mode: "active" });
  }

  onProjectSwitch(windowId: number, projectId: string, projectPath?: string): void {
    this.activeProjectId = projectId;
    this.windowProjectContexts.set(windowId, { projectId, projectPath, mode: "switch" });

    const shard = this.ensureShardForProject(projectId);

    if (!shard.lifecycle.child) {
      shard.shouldResyncProjectContext = true;
      this.rerouteWindowPortIfNeeded(windowId);
      this.scheduleIdleSweep();
      return;
    }

    shard.send({
      type: "project-switch",
      windowId,
      projectId,
      ...(projectPath ? { projectPath } : {}),
    });
    this.rerouteWindowPortIfNeeded(windowId);
    this.scheduleIdleSweep();
  }

  async gracefulKill(id: string): Promise<string | null> {
    const shard = this.shardForTerminal(id);
    const promise = sendPtyHostRpc<GracefulKillResult>(
      shard,
      `graceful-kill-${id}`,
      (requestId) => ({ type: "graceful-kill", id, requestId }),
      { method: "graceful-kill", timeoutMs: PTY_TIMEOUTS["graceful-kill"] }
    );
    const result = await promise.catch((error: unknown) => {
      // Sending a kill to a host that isn't there only mutates local bookkeeping.
      // Skip whenever the host is known to be gone — either because the broker
      // clear told us via a typed BrokerError (HOST_EXITED / APP_SHUTDOWN), or
      // because we notice it ourselves (null child or disposed client, e.g.
      // restart pending, max restarts exhausted, or app quit arriving during
      // the 5s timeout window). TIMEOUT is excluded: a per-request timeout
      // with a live host should still escalate to a forced kill.
      const isHostGoneBrokerError = error instanceof BrokerError && error.code !== "TIMEOUT";
      if (isHostGoneBrokerError || !shard.lifecycle.child || this.isDisposed) {
        return { sessionId: null };
      }
      this.kill(id, "graceful-kill-timeout");
      return { sessionId: null };
    });
    return result.sessionId;
  }

  /**
   * End a trashed terminal's grace now (#15728), only for the incarnation the
   * caller closed. Null when the host did not answer: it may or may not have
   * started, and the caller's wait finds out from the exit.
   */
  async endTrashGrace(id: string, expectedGeneration: number): Promise<EndTrashGraceStatus | null> {
    if (this.isDisposed) return null;
    return sendPtyHostRpc<EndTrashGraceStatus>(
      this.shardForTerminal(id),
      `end-trash-grace-${id}`,
      (requestId) => ({ type: "end-trash-grace", id, requestId, expectedGeneration }),
      { method: "end-trash-grace", timeoutMs: END_TRASH_GRACE_TIMEOUT_MS }
    ).catch(() => null);
  }

  /**
   * Graceful project kill that reports whether the host actually confirmed the
   * teardown, so destructive callers (project close+kill, project/scratch
   * remove) can fail closed instead of wiping restoration state on a guess.
   *
   * Mirrors the single-terminal {@link gracefulKill} triage: a typed
   * BrokerError of HOST_EXITED/APP_SHUTDOWN (or a locally-observed dead/disposed
   * client) means the host is gone and teardown is real — confirmed, with
   * nothing further to capture. A per-request TIMEOUT with a live host means the
   * teardown is NOT confirmed: agents may still be running, so the caller must
   * keep the project's restoration state and let the user retry. Unexpected
   * errors reject; callers treat that as fail-closed too.
   *
   * Both failure paths still return whatever the host streamed before it went
   * quiet (#12180) — `sessions` says what was captured, `confirmed` says whether
   * the teardown was acknowledged, and the two are independent.
   *
   * Contract of `confirmed: true`: the host acknowledged and ran the teardown
   * (graceful shutdown + a hard kill per terminal, issued for every terminal
   * before the aggregate resolves — including a terminal that outran its own
   * budget, see PtyManager.gracefulKillByProject), or the host is gone. It is
   * NOT a guarantee that every OS process was reaped, and it does not reconcile
   * with pty-host crash recovery, which can replay an in-flight `pendingSpawns`
   * terminal as a fresh incarnation after a host exit — that race is owned by
   * the crash-recovery path (#11339), not this method.
   */
  async gracefulKillByProjectConfirmed(
    projectId: string,
    options?: { preserveSession?: boolean }
  ): Promise<GracefulKillByProjectOutcome> {
    this.emitProjectKillRequested(projectId);
    const shard = this.shardForProjectQuery(projectId);
    const inFlight: {
      requestId: string | null;
      results: Array<{ id: string; agentSessionId: string | null }>;
    } = { requestId: null, results: [] };
    this.partialGracefulKills.set(projectId, inFlight);
    try {
      const sessions = await sendPtyHostRpc<Array<{ id: string; agentSessionId: string | null }>>(
        shard,
        `graceful-kill-by-project-${projectId}`,
        (requestId) => {
          // Set before the request goes out, so no progress event can arrive
          // uncorrelated. `sendPtyHostRpc` builds exactly once.
          inFlight.requestId = requestId;
          return {
            type: "graceful-kill-by-project",
            projectId,
            requestId,
            ...(options?.preserveSession !== undefined
              ? { preserveSession: options.preserveSession }
              : {}),
          };
        },
        { method: "graceful-kill-by-project", timeoutMs: PTY_TIMEOUTS["graceful-kill-by-project"] }
      );
      return { confirmed: true, sessions };
    } catch (error) {
      // Whatever the host streamed before it stopped answering are real ids:
      // the failure says the teardown wasn't acknowledged, not that nothing was
      // captured. Returning them costs nothing (`confirmed` is reported
      // separately and unchanged) and saves a resume (#12180).
      const streamed = this.getPartialGracefulKillResults(projectId);
      const isHostGoneBrokerError = error instanceof BrokerError && error.code !== "TIMEOUT";
      if (isHostGoneBrokerError || !shard.lifecycle.child || this.isDisposed) {
        // Host is gone: its terminals are gone with it. Teardown is confirmed;
        // nothing further was capturable.
        return { confirmed: true, sessions: streamed };
      }
      if (error instanceof BrokerError && error.code === "TIMEOUT") {
        // Live host, per-request timeout — the kill was not acknowledged.
        return { confirmed: false, sessions: streamed };
      }
      // Genuinely unexpected — not a broker outcome at all. Rejecting is the
      // fail-closed contract callers are written against, and it costs
      // `streamed`, which has nowhere to ride out on this path.
      throw error;
    } finally {
      // Only our own entry: a second kill of the same project (hibernation or
      // idle auto-close racing the quit) has already replaced it, and dropping
      // its captures here would hand it the empty array this fix exists to
      // avoid.
      if (this.partialGracefulKills.get(projectId) === inFlight) {
        this.partialGracefulKills.delete(projectId);
      }
    }
  }

  /**
   * Per-terminal captures the host has streamed for a `gracefulKillByProject`
   * that is still in flight.
   *
   * The aggregate reply waits on the slowest pane in the project, so a caller
   * that races it against a shorter deadline — the quit chain does, per project
   * — reads this on timeout rather than discarding the captures that did land
   * (#12180). Empty once the call settles, and when none is running.
   */
  getPartialGracefulKillResults(
    projectId: string
  ): Array<{ id: string; agentSessionId: string | null }> {
    return [...(this.partialGracefulKills.get(projectId)?.results ?? [])];
  }

  async gracefulKillByProject(
    projectId: string,
    options?: { preserveSession?: boolean }
  ): Promise<Array<{ id: string; agentSessionId: string | null }>> {
    return this.gracefulKillByProjectConfirmed(projectId, options)
      .then((outcome) => outcome.sessions)
      .catch(() => []);
  }

  /**
   * Fired synchronously before a project-wide kill is sent, so Main-side owners
   * of service-managed PTYs (the dev preview) can cancel work that would revive
   * them. The `exit` events that follow arrive too late to stop a respawn
   * already queued behind the kill.
   */
  private emitProjectKillRequested(projectId: string): void {
    try {
      this.emit("project-kill-requested", projectId);
    } catch (err) {
      logWarn("[PtyClient] project-kill-requested listener threw", {
        error: formatErrorMessage(err, "project-kill-requested listener failed"),
      });
    }
  }

  async killByProject(projectId: string): Promise<number> {
    this.emitProjectKillRequested(projectId);
    const shard = this.shardForProjectQuery(projectId);
    const promise = sendPtyHostRpc<number>(
      shard,
      `kill-by-project-${projectId}`,
      (requestId) => ({ type: "kill-by-project", projectId, requestId }),
      { method: "kill-by-project", timeoutMs: PTY_TIMEOUTS["kill-by-project"] }
    );
    return promise.catch(() => 0);
  }

  async getProjectStats(projectId: string): Promise<{
    terminalCount: number;
    processIds: number[];
    terminalTypes: Record<string, number>;
  }> {
    const shard = this.shardForProjectQuery(projectId);
    const promise = sendPtyHostRpc<{
      terminalCount: number;
      processIds: number[];
      terminalTypes: Record<string, number>;
    }>(shard, `project-stats-${projectId}`, (requestId) => ({
      type: "get-project-stats",
      projectId,
      requestId,
    }));
    return promise.catch(() => ({ terminalCount: 0, processIds: [], terminalTypes: {} }));
  }

  /**
   * On-demand rollup of resident memory across every live terminal's process
   * subtree, grouped by project. Reads the warm ProcessTreeCache in each shard —
   * no extra OS sweep — and merges across shards (a project lives on exactly
   * one shard, so rows never need cross-shard PID dedup). Resolves to an
   * unavailable rollup on IPC failure/timeout so callers never throw.
   */
  async getMemoryRollup(): Promise<MemoryRollup> {
    const shards = this.fanOutShards();
    const rollups = (
      await Promise.all(
        shards.map((shard) => {
          const promise = sendPtyHostRpc<MemoryRollup>(shard, "memory-rollup", (requestId) => ({
            type: "get-memory-rollup",
            requestId,
          }));
          return promise.catch(() => null);
        })
      )
    ).filter((rollup): rollup is MemoryRollup => rollup !== null);
    if (rollups.length === 0) {
      return {
        byProject: [],
        totalMemoryKb: 0,
        memorySource: "resident",
        totalProcessCount: 0,
        terminalCount: 0,
        available: false,
        sampledAt: Date.now(),
      };
    }
    const merged = rollups.length === 1 ? rollups[0] : mergeMemoryRollups(rollups);
    // A shard that failed/timed out leaves its terminals unaccounted — the
    // partial numbers must not masquerade as a complete, trustworthy rollup
    // (consumers gate per-project memory displays on `available`).
    if (rollups.length < shards.length) {
      return { ...merged, available: false };
    }
    return merged;
  }

  /**
   * Every live PTY on every shard with its sampled process tree, plus tree
   * samples for `extraPids` (processes Main owns, such as plugin children).
   * Reads each shard's warm census — no extra OS sweep. A shard that fails or
   * times out is left out and reported through `shardsFailed`, never as an
   * empty answer.
   */
  async getProcessInventory(extraPids: readonly number[] = []): Promise<{
    inventories: HostProcessInventory[];
    shardsTotal: number;
    shardsFailed: number;
  }> {
    const shards = this.fanOutShards();
    // A host mid-restart is not fanned out to, but its terminals are still
    // missing from the answer — it counts as a failure, not as nothing.
    const unreachable = Math.max(
      0,
      [...this.shards.values()].filter((shard) => !shard.retired).length - shards.length
    );
    const pids = [...extraPids];
    const results = await Promise.all(
      shards.map((shard) =>
        sendPtyHostRpc<HostProcessInventory>(shard, "process-inventory", (requestId) => ({
          type: "get-process-inventory",
          requestId,
          // Plugin children are no shard's own; every census covers them, so
          // each is asked and Main keeps the freshest reading rather than a sum.
          pids,
        })).catch(() => null)
      )
    );
    const inventories = results.filter(
      (inventory): inventory is HostProcessInventory => inventory !== null
    );
    return {
      inventories,
      shardsTotal: shards.length + unreachable,
      shardsFailed: shards.length - inventories.length + unreachable,
    };
  }

  /**
   * End processes still running after their terminal closed. Each shard acts
   * only on targets its own lineage ledger recorded, re-verifying identity
   * before every signal, so fanning out to all of them is safe. A shard that
   * can't answer leaves its share counted as unchecked — never as ended.
   */
  async killClosedTerminalProcesses(
    targets: readonly ClosedProcessKillTarget[]
  ): Promise<ClosedProcessKillResult> {
    const shards = this.fanOutShards();
    // A host mid-restart isn't asked, and its targets may well be its own.
    const unreachable = Math.max(
      0,
      [...this.shards.values()].filter((shard) => !shard.retired).length - shards.length
    );
    const unique = new Map<string, ClosedProcessKillTarget>();
    for (const { pid, startTime } of targets) unique.set(`${pid}@${startTime}`, { pid, startTime });
    const list = [...unique.values()];
    const results = await Promise.all(
      shards.map((shard) =>
        sendPtyHostRpc<ClosedProcessKillResult>(
          shard,
          "closed-terminal-processes-killed",
          (requestId) => ({ type: "kill-closed-terminal-processes", requestId, targets: list }),
          { method: "kill-closed-terminal-processes", timeoutMs: CLOSED_PROCESS_KILL_TIMEOUT_MS }
        ).catch(() => null)
      )
    );
    const answered = results.filter((r): r is ClosedProcessKillResult => r !== null);
    const ended = answered.reduce((sum, r) => sum + r.ended, 0);
    const stillRunning = answered.reduce((sum, r) => sum + r.stillRunning, 0);
    const exiting = answered.reduce((sum, r) => sum + r.exiting, 0);
    const unchecked = answered.reduce((sum, r) => sum + r.unchecked, 0);
    const accounted = ended + stillRunning + exiting + unchecked;
    // Every answering shard reports each target it doesn't own as untracked, so
    // a target is untracked only when every shard said so. If any shard didn't
    // answer, the targets nobody claimed may be that shard's.
    if (answered.length < shards.length || unreachable > 0 || shards.length === 0) {
      return {
        ended,
        stillRunning,
        exiting,
        unchecked: unchecked + Math.max(0, list.length - accounted),
        notTracked: 0,
      };
    }
    return {
      ended,
      stillRunning,
      exiting,
      unchecked,
      notTracked: Math.max(0, list.length - accounted),
    };
  }

  /**
   * Acknowledge data processing for flow control.
   */
  acknowledgeData(id: string, byteCount: number): void {
    this.shardForTerminal(id).send({ type: "acknowledge-data", id, byteCount });
  }

  /**
   * Drop input queued for the terminal but not yet written to it. Bytes the
   * PTY already took can't be recalled; everything still waiting is.
   */
  cancelPendingInput(id: string): void {
    this.shardForTerminal(id).send({ type: "cancel-pending-input", id });
  }

  /**
   * Force resume a terminal that may be paused due to backpressure.
   * This is a user-initiated action to unblock a terminal when the
   * automatic flow control gets stuck.
   */
  forceResume(id: string): void {
    this.shardForTerminal(id).send({ type: "force-resume", id });
  }

  /**
   * Get terminal IDs for a specific project. `strict` rejects when the host
   * doesn't answer instead of resolving `[]`, for a caller that must not
   * mistake an unread inventory for an empty one.
   */
  async getTerminalsForProjectAsync(
    projectId: string,
    options?: { strict?: boolean }
  ): Promise<string[]> {
    const shard = this.shardForProjectQuery(projectId);
    const promise = sendPtyHostRpc<string[]>(shard, `terminals-${projectId}`, (requestId) => ({
      type: "get-terminals-for-project",
      projectId,
      requestId,
    }));
    return options?.strict === true ? promise : promise.catch(() => []);
  }

  /**
   * A project's terminal records, read in one request from the shard that
   * owns the project, where `getTerminalsForProjectAsync` plus a
   * `getTerminalAsync` per id costs a request per terminal (#17776). Resolves
   * `[]` when the host doesn't answer, as the id read does.
   *
   * Each record is read from the shard that owns its id, where every id-based
   * call for it goes, as the per-id read did. An id that moved to another
   * shard while the host answered is read again from its owner, and kept only
   * when that record names this project: a preserved exit lingers on its old
   * shard after the id respawns elsewhere (#16811).
   */
  async getProjectTerminalsAsync(projectId: string): Promise<TerminalInfoResponse[]> {
    const shard = this.shardForProjectQuery(projectId);
    const terminals = await sendPtyHostRpc<TerminalInfoResponse[]>(
      shard,
      `project-terminals-${projectId}`,
      (requestId) => ({ type: "get-project-terminals", projectId, requestId })
    ).catch(() => []);
    if (terminals.every((terminal) => this.shardForTerminal(terminal.id) === shard)) {
      return terminals;
    }
    const owned = await Promise.all(
      terminals.map(async (terminal) => {
        if (this.shardForTerminal(terminal.id) === shard) return terminal;
        const moved = await this.getTerminalAsync(terminal.id);
        return moved?.projectId === projectId ? moved : null;
      })
    );
    return owned.filter((terminal) => terminal !== null);
  }

  /**
   * Get terminal info by ID. Passing `submissionToken` additionally resolves
   * that submission's correlation record onto the response (#12337) — the same
   * round trip, so a status read correlating a send costs no extra RPC.
   *
   * The id suffix is a debug label only — `RequestResponseBroker.generateId`
   * already makes every request id unique — but it names the token-bearing
   * variant so a stalled correlation read is distinguishable in broker traces.
   */
  /**
   * `strict` rejects when a live host fails to answer in time instead of
   * resolving `null`, so a caller confirming that a terminal is gone doesn't
   * mistake a stalled query for its absence. A host that is gone still resolves
   * `null` — its terminals went with it. `codexLimit` asks when the pane's
   * spent Codex window resets (#17906).
   */
  async getTerminalAsync(
    id: string,
    submissionToken?: string,
    options?: { strict?: boolean; codexLimit?: CodexLimitQuery }
  ): Promise<TerminalInfoResponse | null> {
    const shard = this.shardForTerminal(id);
    const codexLimit = options?.codexLimit;
    const promise = sendPtyHostRpc<TerminalInfoResponse | null>(
      shard,
      submissionToken === undefined ? `terminal-${id}` : `terminal-${id}-sub-${submissionToken}`,
      (requestId) => ({
        type: "get-terminal",
        id,
        requestId,
        submissionToken,
        ...(codexLimit !== undefined && { codexLimit }),
      })
    );
    return promise.catch((error) => {
      if (
        options?.strict &&
        error instanceof BrokerError &&
        error.code === "TIMEOUT" &&
        shard.lifecycle.child &&
        !this.isDisposed
      ) {
        throw error;
      }
      return null;
    });
  }

  /**
   * The status fields a bulk status read needs, for many terminals at once
   * (#17809): one request per owning shard rather than one full record read per
   * id, and no native grid read on the host. Passing `submissionToken` also
   * resolves that submission's record per terminal.
   *
   * An id missing from the map was not observed — its shard holds no record for
   * it, is down or still booting, or failed to answer in time — so a caller
   * must not read its absence as "nothing to report". Never rejects.
   */
  async getTerminalStatusFieldsAsync(
    ids: readonly string[],
    submissionToken?: string
  ): Promise<Map<string, PtyHostTerminalStatusFields>> {
    const fields = new Map<string, PtyHostTerminalStatusFields>();
    const unique = [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))];
    if (unique.length === 0) return fields;
    await Promise.all(
      [...this.groupByOwnerShard(unique)].map(async ([shard, shardIds]) => {
        // A request to a host that isn't up would only sit out the broker's
        // deadline and hold every other shard's answer back with it.
        if (shard.retired || !shard.isRunning()) return;
        const terminals = await sendPtyHostRpc<PtyHostTerminalStatusFields[]>(
          shard,
          "terminal-status-fields",
          (requestId) => ({
            type: "get-terminal-status-fields",
            ids: shardIds,
            requestId,
            ...(submissionToken !== undefined ? { submissionToken } : {}),
          })
        ).catch(() => [] as PtyHostTerminalStatusFields[]);
        // Only what this shard was asked about counts as its answer.
        const asked = new Set(shardIds);
        for (const terminal of terminals) {
          if (asked.has(terminal.id)) fields.set(terminal.id, terminal);
        }
      })
    );
    return fields;
  }

  /** Get available terminals (idle or waiting for user input), across all shards */
  async getAvailableTerminalsAsync(): Promise<TerminalInfoResponse[]> {
    const results = await Promise.all(
      this.fanOutShards().map((shard) => {
        const promise = sendPtyHostRpc<TerminalInfoResponse[]>(
          shard,
          "available-terminals",
          (requestId) => ({ type: "get-available-terminals", requestId })
        );
        return promise.catch(() => [] as TerminalInfoResponse[]);
      })
    );
    return results.flat();
  }

  /** Get terminals filtered by agent state, across all shards */
  async getTerminalsByStateAsync(
    state: import("../../shared/types/agent.js").AgentState
  ): Promise<TerminalInfoResponse[]> {
    const results = await Promise.all(
      this.fanOutShards().map((shard) => {
        const promise = sendPtyHostRpc<TerminalInfoResponse[]>(
          shard,
          `terminals-by-state-${state}`,
          (requestId) => ({ type: "get-terminals-by-state", state, requestId })
        );
        return promise.catch(() => [] as TerminalInfoResponse[]);
      })
    );
    return results.flat();
  }

  /** Get all terminals, across all shards */
  async getAllTerminalsAsync(): Promise<TerminalInfoResponse[]> {
    return (await this.getAllTerminalsWithCompletenessAsync()).terminals;
  }

  /**
   * Get all terminals plus whether every shard actually answered.
   *
   * {@link getAllTerminalsAsync} substitutes `[]` for a failed shard, so a
   * total pty-host outage is indistinguishable from a machine with no
   * terminals — both resolve to an empty array with no rejection. That is
   * tolerable for a count that will self-correct on the next poll, but not for
   * a caller whose contract says "empty means genuinely nothing running":
   * reporting a fleet as clear because the host stopped answering is the one
   * wrong answer such a caller must never give.
   *
   * `degraded` is true when at least one shard failed, so callers can retain
   * their last known-good view instead of publishing a false zero.
   *
   * `readyOnly` asks only hosts that have announced ready. With none ready,
   * `fanOutShards` still hands back the default host, which can answer before
   * its terminals are replayed: a read that vouches for completeness counts
   * that host as failed instead of taking its answer.
   */
  async getAllTerminalsWithCompletenessAsync(options: { readyOnly?: boolean } = {}): Promise<{
    terminals: TerminalInfoResponse[];
    degraded: boolean;
    shardsTotal: number;
    shardsFailed: number;
  }> {
    const fanOut = this.fanOutShards();
    const shards =
      options.readyOnly === true
        ? fanOut.filter(
            (shard) =>
              !shard.retired && shard.lifecycle.isInitialized && shard.lifecycle.child !== null
          )
        : fanOut;
    // A host mid-restart is not fanned out to, but its terminals are still
    // missing from the answer — it counts as a failure, not as nothing.
    const unreachable = Math.max(
      shards.length === 0 ? 1 : 0,
      [...this.shards.values()].filter((shard) => !shard.retired).length - shards.length
    );
    const results = await Promise.all(
      shards.map((shard) => {
        const promise = sendPtyHostRpc<TerminalInfoResponse[]>(
          shard,
          "all-terminals",
          (requestId) => ({ type: "get-all-terminals", requestId })
        );
        return promise.then(
          (terminals) =>
            Array.isArray(terminals)
              ? { terminals, ok: true }
              : { terminals: [] as TerminalInfoResponse[], ok: false },
          () => ({ terminals: [] as TerminalInfoResponse[], ok: false })
        );
      })
    );
    const shardsFailed = results.filter((r) => !r.ok).length + unreachable;
    return {
      terminals: results.flatMap((r) => r.terminals),
      degraded: shardsFailed > 0,
      shardsTotal: shards.length + unreachable,
      shardsFailed,
    };
  }

  /**
   * Get an on-demand structured flow-control snapshot from the pty-host fabric
   * (per-terminal flow status, held pause tokens, queue depths, backpressure
   * stats, and resource-governor state). With multiple shards the top-level
   * governor/event-loop fields carry the worst-shard view and `shards` the
   * per-shard breakdown. Used by `DiagnosticsCollector` for support bundles.
   * Resolves to an empty snapshot on IPC failure/timeout — the diagnostics
   * caller never throws.
   */
  async getFlowControlSnapshotAsync(): Promise<FlowControlSnapshot> {
    const shards = this.fanOutShards();
    const results = (
      await Promise.all(
        shards.map((shard) => {
          const promise = sendPtyHostRpc<FlowControlSnapshot>(
            shard,
            "flow-control-snapshot",
            (requestId) => ({ type: "get-flow-control-snapshot", requestId })
          );
          return promise.then(
            (snapshot) => ({ shardKey: shard.key, snapshot }),
            () => null
          );
        })
      )
    ).filter(
      (entry): entry is { shardKey: string; snapshot: FlowControlSnapshot } => entry !== null
    );
    if (results.length === 0) {
      return {
        timestamp: Date.now(),
        terminals: [],
        queueDepth: [],
        totalPendingBytes: 0,
        stats: { pauseCount: 0, resumeCount: 0, suspendCount: 0, forceResumeCount: 0 },
        resourceGovernor: {
          isThrottling: false,
          isWarning: false,
          activeProfile: "balanced",
          smoothedUtilizationPercent: null,
          throttleDurationMs: 0,
        },
        eventLoop: null,
      };
    }
    // With every shard reporting and only one shard live, pass the snapshot
    // through untouched (legacy shape). A partial fan-out (a shard timed out)
    // always goes through the merge so the `shards` breakdown makes the
    // missing shard observable to diagnostics instead of silently vanishing.
    if (results.length === 1 && shards.length === 1) {
      return results[0].snapshot;
    }
    return mergeFlowControlSnapshots(results);
  }

  /**
   * On-demand worker-governance snapshot from the pty-host fabric (per-slot
   * analysis worker pool state + host process memory, summed across shards).
   * Resolves null when every shard fails/times out — the governance caller
   * reports the provider as errored rather than throwing.
   */
  async getWorkerGovernanceSnapshotAsync(): Promise<PtyHostWorkerGovernanceSnapshot | null> {
    const snapshots = (
      await Promise.all(
        this.fanOutShards().map((shard) => {
          const promise = sendPtyHostRpc<PtyHostWorkerGovernanceSnapshot>(
            shard,
            "worker-governance-snapshot",
            (requestId) => ({ type: "get-worker-governance-snapshot", requestId })
          );
          return promise.catch(() => null);
        })
      )
    ).filter((snapshot): snapshot is PtyHostWorkerGovernanceSnapshot => snapshot !== null);
    if (snapshots.length === 0) return null;
    if (snapshots.length === 1) return snapshots[0];
    return {
      timestamp: Math.max(...snapshots.map((s) => s.timestamp)),
      workers: snapshots.flatMap((s) => s.workers),
      hostMemory: {
        rssBytes: snapshots.reduce((sum, s) => sum + s.hostMemory.rssBytes, 0),
        heapUsedBytes: snapshots.reduce((sum, s) => sum + s.hostMemory.heapUsedBytes, 0),
        externalBytes: snapshots.reduce((sum, s) => sum + s.hostMemory.externalBytes, 0),
      },
    };
  }

  /**
   * Scan semantic buffers for `query` and return one ANSI-stripped snippet per
   * matching terminal. Substring (case-insensitive) unless `isRegex` is true.
   * With `terminalIds`, only those terminals' owning shards are asked, each for
   * its own ids; without, every terminal on every shard is scanned. Never
   * rejects: a regex compile error yields no matches, and a shard that fails,
   * times out, or is mid-restart keeps the other shards' matches but marks the
   * answer incomplete, so its silence never reads as "nothing matched".
   */
  async searchSemanticBuffersAsync(
    query: string,
    isRegex: boolean,
    terminalIds?: readonly string[]
  ): Promise<import("../../shared/types/ipc/terminal.js").SemanticSearchResult> {
    const reachable = this.fanOutShards();
    let targets: Array<[PtyShard, string[] | undefined]>;
    let unreachable: number;
    if (terminalIds === undefined) {
      targets = reachable.map((shard) => [shard, undefined]);
      unreachable = Math.max(
        0,
        [...this.shards.values()].filter((shard) => !shard.retired).length - reachable.length
      );
    } else {
      // A scoped search needs only the shards that own its terminals.
      const owners = [...this.groupByOwnerShard(terminalIds)];
      targets = owners.filter(([shard]) => reachable.includes(shard));
      unreachable = owners.length - targets.length;
    }
    // With nothing ready, `fanOutShards` still hands back the default shard, and
    // a host that hasn't announced ready can answer before its terminals are
    // replayed, so its answer can't vouch for a complete search.
    const allLive = targets.every(
      ([shard]) => !shard.retired && shard.lifecycle.isInitialized && shard.lifecycle.child !== null
    );
    const results = await Promise.all(
      targets.map(([shard, ids]) =>
        sendPtyHostRpc<import("../../shared/types/ipc/terminal.js").SemanticSearchMatch[]>(
          shard,
          "semantic-search",
          (requestId) => ({
            type: "search-semantic-buffers",
            query,
            isRegex,
            requestId,
            ...(ids ? { terminalIds: ids } : {}),
          })
        ).then(
          (matches) => ({ matches, ok: true }),
          () => ({
            matches: [] as import("../../shared/types/ipc/terminal.js").SemanticSearchMatch[],
            ok: false,
          })
        )
      )
    );
    return {
      matches: results.flatMap((r) => r.matches),
      complete: unreachable === 0 && allLive && results.every((r) => r.ok),
    };
  }

  /** Whether the host wrote the mode reset; false for a terminal it can't reach. */
  async resetTerminalModesAsync(id: string): Promise<boolean> {
    const shard = this.shardForTerminal(id);
    const promise = sendPtyHostRpc<boolean>(shard, `reset-modes-${id}`, (requestId) => ({
      type: "reset-terminal-modes",
      id,
      requestId,
    }));
    return promise.catch(() => false);
  }

  /**
   * Arm or disarm reporting the terminal's settled Codex stop (#17909);
   * `restoreIdentity` names the stop saved before a cold restart (#18193).
   */
  setCodexLimitContinue(id: string, armed: boolean, restoreIdentity?: string | null): void {
    this.shardForTerminal(id).send({
      type: "set-codex-limit-continue",
      id,
      armed,
      ...(restoreIdentity !== undefined && { restoreIdentity }),
    });
  }

  /**
   * Have the terminal's host check the pane is still at `stop` and type the
   * line that continues it (#17909). Rejects when the host didn't answer.
   */
  continueCodexLimitAsync(id: string, stop: CodexLimitStopRef): Promise<CodexLimitContinueResult> {
    const shard = this.shardForTerminal(id);
    return sendPtyHostRpc<CodexLimitContinueResult>(
      shard,
      `continue-codex-limit-${id}`,
      (requestId) => ({ type: "continue-codex-limit", id, requestId, stop }),
      { method: "continue-codex-limit", timeoutMs: CONTINUE_CODEX_LIMIT_TIMEOUT_MS }
    );
  }

  /**
   * Whether the terminal still shows the limit stop its host reported
   * (#18510), read off a fresh screen; null when it couldn't be read, or the
   * host didn't answer.
   */
  limitStopShownAsync(id: string, stop: CodexLimitStopRef): Promise<boolean | null> {
    const shard = this.shardForTerminal(id);
    return sendPtyHostRpc<boolean | null>(
      shard,
      `check-limit-stop-${id}`,
      (requestId) => ({ type: "check-limit-stop", id, requestId, stop }),
      { method: "check-limit-stop", timeoutMs: CHECK_LIMIT_STOP_TIMEOUT_MS }
    ).catch(() => null);
  }

  /** Replay terminal history */
  async replayHistoryAsync(id: string, maxLines: number = 100): Promise<number> {
    const shard = this.shardForTerminal(id);
    const promise = sendPtyHostRpc<number>(shard, `replay-${id}`, (requestId) => ({
      type: "replay-history",
      id,
      maxLines,
      requestId,
    }));
    return promise.catch(() => 0);
  }

  /**
   * Get serialized terminal state for fast restoration.
   * Returns the serialized state from the headless xterm instance.
   * @param id - Terminal identifier
   * @returns Serialized state string or null if terminal not found
   */
  async getSerializedStateAsync(
    id: string,
    options?: SerializeReadOptions
  ): Promise<SerializedTerminalSnapshot | null> {
    const shard = this.shardForTerminal(id);
    // Extended timeout for large terminals with lots of scrollback (see PTY_TIMEOUTS).
    const promise = sendPtyHostRpc<SerializedTerminalSnapshot | null>(
      shard,
      `serialize-${id}`,
      (requestId) => ({
        type: "get-serialized-state",
        id,
        requestId,
        ...(options?.tailRows !== undefined ? { tailRows: options.tailRows } : {}),
        ...(options?.forView ? { forView: true as const } : {}),
        ...(options?.markHistory ? { markHistory: true as const } : {}),
        ...(options?.historyMark !== undefined ? { historyMark: options.historyMark } : {}),
      }),
      { method: "get-serialized-state", timeoutMs: PTY_TIMEOUTS["get-serialized-state"] }
    );
    return promise.catch(() => {
      console.warn(`[PtyClient] getSerializedState timeout for ${id}`);
      return null;
    });
  }

  /**
   * Get terminal information for diagnostic display.
   */
  async getTerminalInfo(
    id: string
  ): Promise<import("../../shared/types/ipc.js").TerminalInfoPayload | null> {
    const shard = this.shardForTerminal(id);
    const promise = sendPtyHostRpc<import("../../shared/types/ipc.js").TerminalInfoPayload | null>(
      shard,
      `terminal-info-${id}`,
      (requestId) => ({ type: "get-terminal-info", id, requestId })
    );
    return promise.catch(() => null);
  }

  /** Get a snapshot of terminal state (async due to IPC) */
  async getTerminalSnapshot(id: string): Promise<TerminalSnapshot | null> {
    const shard = this.shardForTerminal(id);
    const promise = sendPtyHostRpc<TerminalSnapshot | null>(
      shard,
      `snapshot-${id}`,
      (requestId) => ({ type: "get-snapshot", id, requestId }),
      { method: "get-snapshot", timeoutMs: PTY_TIMEOUTS["get-snapshot"] }
    );
    return promise.catch(() => null);
  }

  /** Get snapshots for all terminals (async due to IPC), across all shards */
  async getAllTerminalSnapshots(): Promise<TerminalSnapshot[]> {
    const results = await Promise.all(
      this.fanOutShards().map((shard) => {
        const promise = sendPtyHostRpc<TerminalSnapshot[]>(
          shard,
          "all-snapshots",
          (requestId) => ({ type: "get-all-snapshots", requestId }),
          { method: "get-all-snapshots", timeoutMs: PTY_TIMEOUTS["get-all-snapshots"] }
        );
        return promise.catch(() => [] as TerminalSnapshot[]);
      })
    );
    return results.flat();
  }

  markChecked(id: string): void {
    this.shardForTerminal(id).send({ type: "mark-checked", id });
  }

  /**
   * Hand the host the conversation a live run was attributed to (#15268). The
   * cached spawn options are deliberately left alone, unlike `updateTitle`:
   * crash recovery replays them as a fresh launch, and a fresh launch starts a
   * new conversation that this id doesn't describe.
   */
  noteLiveAgentSessionId(id: string, sessionId: string, launchGeneration: number): void {
    this.shardForTerminal(id).send({
      type: "note-live-agent-session-id",
      id,
      sessionId,
      launchGeneration,
    });
  }

  updateTitle(id: string, title: string, titleMode: PanelTitleMode): void {
    // Keep the cached spawn options in step. `respawnPendingForShard` replays
    // them verbatim after a pty-host crash and `TerminalProcess` re-stamps the
    // title from them, so a stale entry would quietly restore the launch title
    // over the rename the user just made.
    const pending = this.pendingSpawns.get(id);
    if (pending) this.pendingSpawns.set(id, { ...pending, title, titleMode });
    this.shardForTerminal(id).send({ type: "update-title", id, title, titleMode });
  }

  /**
   * Mirror a renderer-side worktree move onto the pty-host record so the fleet
   * projection groups the run where it now lives (#12060).
   *
   * The cached spawn options move with it for the same reason `updateTitle`
   * keeps them in step: `respawnPendingForShard` replays them verbatim after a
   * pty-host crash, so a stale entry would quietly re-file the run under the
   * worktree it launched in. `null` deletes the key rather than storing
   * `undefined`, so the replayed options carry no worktree at all.
   */
  updateWorktreeId(id: string, worktreeId: string | null, expectedProjectId: string | null): void {
    const pending = this.pendingSpawns.get(id);
    if (pending) {
      // Same gate the host applies to the live record, on the replay cache:
      // otherwise a refused write would still come back true on the next
      // crash respawn. Null is an identity here too, so an unbound window
      // reaches its own projectless terminals and nothing else.
      if ((pending.projectId ?? null) !== expectedProjectId) return;
      const next = { ...pending };
      if (worktreeId === null) {
        delete next.worktreeId;
      } else {
        next.worktreeId = worktreeId;
      }
      this.pendingSpawns.set(id, next);
    }
    this.shardForTerminal(id).send({
      type: "update-worktree-id",
      id,
      worktreeId,
      expectedProjectId,
    });
  }

  async transitionState(
    id: string,
    event: { type: string; [key: string]: unknown },
    trigger: AgentStateChangeTrigger,
    confidence: number,
    spawnedAt?: number
  ): Promise<boolean> {
    const shard = this.shardForTerminal(id);
    const promise = sendPtyHostRpc<boolean>(
      shard,
      `transition-${id}`,
      (requestId) => ({
        type: "transition-state",
        id,
        requestId,
        event,
        trigger,
        confidence,
        spawnedAt,
      }),
      { method: "transition-state", timeoutMs: PTY_TIMEOUTS["transition-state"] }
    );
    return promise.catch(() => false);
  }

  /**
   * Ask the shards to trim terminal scrollback. `scope` decides who is fair
   * game: `idle-only` spares terminals with a live agent, `all` exempts
   * nothing and is only for the post-pause emergency (#11674).
   *
   * Resolves with the summed counts rather than void because the trim's effect
   * is invisible to a footprint re-sample: it drops JS references, and nothing
   * returns to the OS inside any settle window main can afford to wait. The
   * counts are the only account of what it did — a record of the shrink each
   * host applied and dispatched, not of a worker confirming it landed.
   *
   * `shardsTotal` counts every live shard, not just the ones that could be
   * reached — a shard still booting or mid-restart is counted as failed rather
   * than quietly dropped from the denominator, so an incomplete fan-out can
   * never read as "nothing was eligible".
   */
  async trimState(targetLines: number, scope: TrimStateScope): Promise<TrimStateSummary> {
    const liveShards = [...this.shards.values()].filter((shard) => !shard.retired);
    const reachable = new Set(this.fanOutShards());
    const results = await Promise.all(
      liveShards.map((shard) =>
        reachable.has(shard)
          ? sendPtyHostRpc<TrimStateResult>(shard, "trim-state", (requestId) => ({
              type: "trim-state",
              targetLines,
              requestId,
              scope,
            })).catch(() => null)
          : Promise.resolve(null)
      )
    );
    const summary: TrimStateSummary = {
      trimmed: 0,
      skipped: 0,
      shardsTotal: liveShards.length,
      shardsFailed: 0,
    };
    for (const result of results) {
      if (!result) {
        summary.shardsFailed++;
        continue;
      }
      summary.trimmed += result.trimmed;
      summary.skipped += result.skipped;
    }
    return summary;
  }

  /**
   * Quit-time producer barrier (#12433): have every reachable shard deliver the
   * session captures it has already observed, then acknowledge. Captures ride
   * the same port ahead of each acknowledgement, so once this resolves the
   * records are on Main's bus — persisting them is the caller's next step.
   *
   * Never rejects. `complete` is false when any live shard ran out of budget,
   * could not answer, or could not be reached — as in `trimState`, a shard
   * that cannot be asked is not evidence that it had nothing to deliver.
   */
  async finishAgentSessionCaptures(budgetMs: number): Promise<AgentSessionCaptureFinishResult> {
    const liveShards = [...this.shards.values()].filter((shard) => !shard.retired);
    const reachable = new Set(this.fanOutShards());
    const results = await Promise.all(
      liveShards.map((shard) =>
        reachable.has(shard)
          ? sendPtyHostRpc<AgentSessionCaptureFinishResult>(
              shard,
              "finish-session-captures",
              (requestId) => ({ type: "finish-session-captures", requestId, budgetMs }),
              // The host bounds its own wait; this only covers one that stopped answering.
              { method: "finish-session-captures", timeoutMs: budgetMs + 500 }
            ).catch(() => null)
          : Promise.resolve(null)
      )
    );
    let complete = true;
    let pending = 0;
    for (const result of results) {
      if (!result) {
        complete = false;
        continue;
      }
      complete &&= result.complete;
      pending += result.pending;
    }
    return { complete, pending };
  }

  /** Suppress or resume terminal session persistence across all shards */
  suppressSessionPersistence(suppressed: boolean): void {
    this.sessionPersistSuppressed = suppressed;
    for (const shard of this.shards.values()) {
      shard.send({ type: "set-session-persist-suppressed", suppressed });
    }
  }

  /** Pause all PTY processes during system sleep to prevent buffer overflow */
  pauseAll(): void {
    for (const shard of this.shards.values()) {
      shard.send({ type: "pause-all" });
    }
  }

  /** Resume all PTY processes after system wake with incremental stagger */
  resumeAll(): void {
    for (const shard of this.shards.values()) {
      shard.send({ type: "resume-all" });
    }
  }

  /** Pause health checks during system sleep to prevent time-drift false positives */
  pauseHealthCheck(): void {
    this.healthChecksPaused = true;
    for (const shard of this.shards.values()) {
      shard.watchdog.pause();
    }
  }

  /** Resume health checks after system wake with handshake verification */
  resumeHealthCheck(): void {
    this.healthChecksPaused = false;
    for (const shard of this.shards.values()) {
      shard.watchdog.resume();
    }
  }

  manualRestart(): void {
    for (const shard of this.shards.values()) {
      shard.lifecycle.manualRestart();
    }
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.stopInputDemand();

    getTrashedPidTracker().clearAll();
    this.recentExits.clear();
    console.log("[PtyClient] Disposing...");

    for (const timer of this.shardRetirementTimers.values()) {
      clearTimeout(timer);
    }
    this.shardRetirementTimers.clear();

    // Per shard: watchdog, lifecycle (posts `dispose` to the host, force-kills
    // if it has not exited in time), pending ports, and the broker (rejects
    // pending promises with "Broker disposed"; callers convert to sentinel
    // values via .catch()).
    // A host whose exit batch could not confirm its kills hands them over just
    // before it exits; those finish here, on Main's helper, which dies with
    // Main — so quit waits for them too, briefly.
    this.hostsExited = Promise.all([
      ...Array.from(this.shards.values(), (shard) => shard.dispose()),
      ...this.retiringHostExits,
    ]).then(async (exits) => {
      await this.settleHandoffKills();
      return exits.every(Boolean);
    });
    this.shards.clear();

    this.pendingSpawns.clear();
    this.displacedSpawns.clear();
    this.pendingKillCount.clear();
    this.restartExitSuppression.clear();
    this.windowProjectContexts.clear();
    this.windowFocusedTerminals.clear();
    this.ipcDataMirrorIds.clear();
    this.ipcDataMirrorExplicit.clear();
    this.ipcDataMirrorLeases.clear();
    this.terminalPids.clear();
    this.terminalIdentities.clear();
    this.terminalOwners.clear();
    this.projectShardOverrides.clear();
    this.windowPortShard.clear();
    this.signalAggregator.clear();
    this.memoryPauseTracker.dispose();
    this.removeAllListeners();

    console.log("[PtyClient] Disposed");
  }

  /**
   * Settles once every host disposed by {@link dispose}, or still retiring, is
   * gone: `true` when all of them exited on their own, `false` when any had to
   * be force-killed. Quit awaits this so a host finishes reaping its terminals,
   * trashed ones included, before the app goes away (#13167).
   */
  waitForHostsExited(): Promise<boolean> {
    return this.hostsExited;
  }

  private trackRetiringHost(exit: Promise<boolean>): void {
    this.retiringHostExits.add(exit);
    void exit.finally(() => this.retiringHostExits.delete(exit));
  }

  /** Check if the (default-shard) host is running and initialized */
  isReady(): boolean {
    return this.lifecycle.isRunning();
  }

  /**
   * Get the SharedArrayBuffers for zero-copy terminal I/O (visual rendering).
   * Always returns empty — SharedArrayBuffer is not supported in Electron UtilityProcess.
   */
  getSharedBuffers(): {
    visualBuffers: SharedArrayBuffer[];
    signalBuffer: SharedArrayBuffer | null;
  } {
    return { visualBuffers: [], signalBuffer: null };
  }

  /**
   * Check if SharedArrayBuffer-based I/O is enabled.
   * Always false — Electron UtilityProcess does not support SharedArrayBuffer transfer.
   */
  isSharedBufferEnabled(): boolean {
    return false;
  }
}

/**
 * Per-shard emitter handed to the event router: every `emit` the router (or
 * the events bridge callbacks) performs is redirected into the fabric's
 * {@link PtyClient} funnel, which does cross-shard bookkeeping and then
 * re-emits on the public client emitter. The proxy itself never has
 * listeners.
 */
class ShardEventEmitter extends EventEmitter {
  constructor(private readonly forward: (event: string, args: unknown[]) => boolean) {
    super();
  }

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    return this.forward(String(event), args);
  }
}
