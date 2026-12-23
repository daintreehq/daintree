import { randomUUID } from "node:crypto";
import { holdsWhenBusy } from "../../../shared/types/queuedSend.js";
import {
  GLOBAL_STANDBY_TOOLS,
  globalAssistantMayRelay,
  globalAssistantSessionNumber,
  globalStandbyMayRelay,
  isGlobalAssistantId,
  isGlobalAssistantSlot,
  isGlobalPluginToolOperation,
} from "../../../shared/config/globalAssistant.js";
import {
  ASSISTANT_GLOBAL_CLOSE_CONFIRMATION,
  ASSISTANT_GLOBAL_CLOSE_TOOL,
  ASSISTANT_PRESET_MOVE_DELEGATE,
} from "../../../shared/config/assistantConfirmationDelegation.js";
import { PROJECT_CHECK_DEFAULT_TIMEOUT_MS } from "../../../shared/types/projectCheck.js";
import { REPLY_WAIT_DEFAULT_SECONDS } from "../../../shared/types/replyWait.js";
import { LAUNCH_SETUP_WAIT_DEFAULT_MS } from "../../../shared/utils/launchInNewWorktree.js";
import { DEFAULT_TERMINAL_EXIT_WAIT_MS } from "../../../shared/types/terminalExitWait.js";
import { CLAUDE_UPDATE_AFTER_APPROVAL_MS } from "../../../shared/types/claudeUpdateApply.js";
import { WORKTREE_RETIRE_OWNED_TOOL } from "../../services/mcp-server/sessionToolIds.js";
import {
  MCP_DISPATCH_TIMEOUT_MS,
  MCP_REMOTE_DISPATCH_TIMEOUT_MS,
  remoteHoldUntil,
} from "../../../shared/config/mcpConfirmWindow.js";
import {
  HOST_LIST_PROJECT_BYTES_MAX,
  type HostBringBackArgs,
  type HostBringBackResult,
  type HostCallArgs,
  type HostCallInnerResult,
  type HostCallResult,
  type HostControlOutcome,
  type HostControlOutcomeCode,
  type HostEnsureAnswer,
  type HostEnsureProjectArgs,
  type HostEnsureProjectResult,
  type HostListArgs,
  type HostListEntry,
  type HostListResult,
  HOST_SETTINGS_TOOL,
  type HostSettingsArgs,
  type HostSettingsResult,
  type HostSshHostKeysArgs,
  type HostSshHostKeysResult,
  type HostReviewTrashArgs,
  type HostReviewTrashResult,
  type HostStartAgentSignInArgs,
  type HostStartAgentSignInResult,
  type HostStatusArgs,
  type HostStatusResult,
  type HostWatchArgs,
  type HostWatchResult,
} from "../../../shared/types/hostControl.js";
import {
  DEFAULT_THROWAWAY_TIME_LIMIT_MS,
  HOST_THROWAWAY_TOOL_SIGNATURES,
  HostThrowawayCallSchema,
  THROWAWAY_LAUNCH_TOOL,
  type HostThrowawayCall,
  type HostThrowawayFailure,
  type HostThrowawayRefusal,
} from "../../../shared/types/hostThrowaway.js";
import type { HostBringBackAnswer } from "../../../shared/types/hostWake.js";
import {
  HostSettingsRequests,
  type HostSettingsRequestDeps,
  type WindowApprovalAnswer,
} from "./HostSettingsRequests.js";
import type { PreparedAssistantDelegation } from "../../services/mcp-server/assistantConfirmationsPreference.js";
import { HostWatches, type AgentWatchRead, type HostWatchListener } from "./HostWatches.js";
import type { AssistantPluginNotifications } from "../../services/assistantPluginNotifications.js";
import type { AgentWaitingListener } from "../metrics/agentWaiting.js";
import { runHostBringBack } from "./hostBringBack.js";
import { runHostAgentSignIn } from "./hostAgentSignIn.js";
import { runHostSshHostKeys } from "./hostSshHostKeys.js";
import type { HostSshHostKeysService } from "../client/HostSshHostKeysService.js";
import type { SignInOfferAnswer } from "../canopy/client.js";
import { runHostStatus } from "./hostStatus.js";
import { STATUS_READ_TOOL } from "./projectStatusRead.js";
import { ThrowawaySession } from "./throwawaySession.js";
import { LaunchedAgents, launchedTerminalIds, launchesAgents } from "./launchedAgents.js";
import {
  AGENT_DIRECTORY_BYTES_MAX,
  AGENT_DIRECTORY_ENTRIES_MAX,
  agentDirectoryAs,
  fitAgentDirectory,
  unreadAgentDirectory,
  type AgentDirectory,
} from "../../../shared/types/agentDirectory.js";
import type { HostProjectSummary } from "../../../shared/types/ipc/remoteHosts.js";
import type { HostFleetTargetList } from "../../../shared/types/ipc/hostMetrics.js";
import {
  LOCAL_HOST_ID,
  type HostConnectionState,
  type HostHandshakeInfo,
  type HostId,
  type HostMetricsSummary,
} from "../../../shared/types/remoteHosts.js";
import {
  HOST_CONTROL_UNAVAILABLE_MESSAGE,
  type HostCallContext,
  type HostSettingsContext,
  type HostControlRuntimeHandle,
} from "../../services/mcp-server/hostControlTools.js";
import type {
  HostInventoryHost,
  HostInventorySnapshot,
} from "../../services/globalAssistantInventory.js";
import {
  NOTIFY_KEY_TOOLS,
  NOTIFY_PROMPT_TOOLS,
  TERMINAL_NOTIFY_WHEN_IDLE_TOOL,
  relayCallArmsNotice,
  type FiredNotice,
  type LaneWake,
  type LaneWakeCheck,
} from "../../services/mcp-server/terminalNotify.js";
import { sanitizeNotifyNote } from "../../../shared/types/terminalNotify.js";
import { projectHostLoad } from "./hostLoad.js";
import type { ElapsedStamp } from "../link/elapsed.js";
import { sampleFreshness, type SummaryReceipt } from "../metrics/summaryReceipt.js";
import { projectHostAgentClis, projectHostBuild, projectHostLink } from "./hostObservations.js";
import {
  decodeProjectCursor,
  fitProjectPages,
  inventoryOf,
  pageProjects,
  type ProjectCursor,
  type ProjectPage,
} from "./hostProjectInventory.js";
import { MAX_LISTED_PROJECTS } from "../host/linkMethods.js";
import type { HostControlLinkClient, RelayCallCancel } from "./HostControlLinkClient.js";
import type { AssistantEnsureRequest } from "../projects/HostSwitchService.js";
import {
  MAX_RELAY_ARGS_BYTES,
  MAX_RELAY_RUN_MS,
  RELAY_NOTICE_WINDOW_MS,
  RelayCancelUnconfirmedError,
  type McpCallAnswer,
  type RelayApproveAnswer,
  type RelayApprovePayload,
  type RelayApproveTimedPayload,
  type RelayCallRequest,
  type RelayNotice,
  type RelayNoticeStatusAnswer,
  type RelayNoticeStatusPayload,
  type RelayNoticesPayload,
  type ProjectStatusAnswer,
  type RelayRefusal,
  type StatusPayload,
  type ThrowawayCallAnswer,
  type ThrowawayCallPayload,
} from "./linkMethods.js";
import { canonicalArgsHash } from "../../services/mcp-server/sessionDedup.js";
import { OWNED_RESOURCE_TOOLS } from "../../services/mcp-server/sessionCallOwnership.js";
import { HOST_ALWAYS_ASKS_ACTION_IDS } from "../client/hostDispatchableActions.js";
import type { McpDelegationOffer } from "../../../shared/types/ipc/mcpServer.js";
import { createLogger } from "../../utils/logger.js";
import { isPluginAssistantReachAction } from "../../services/plugin/pluginAssistantReach.js";
import { isBuiltInActionId } from "../../../shared/utils/builtInActionIds.js";

const logger = createLogger("main:HostCallRuntime");

/** A plugin action id's shape, as `PluginService` registers one. */
const HOST_PLUGIN_ACTION_ID_RE = /^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-zA-Z0-9._-]*$/;

/**
 * Whether a tool id could be one of another host's plugin actions (#18255):
 * a plugin's `{pluginId}.{actionId}`, which a built-in id never is. Only a
 * hint: the host's own registry decides, since only it knows what its plugins
 * offer, and a call sent this way runs nowhere as anything else.
 */
function mayNameHostPluginAction(tool: string): boolean {
  return HOST_PLUGIN_ACTION_ID_RE.test(tool) && !isBuiltInActionId(tool);
}

/** A summary as `host.list` holds it until every read settles. */
interface Sampled {
  summary: HostMetricsSummary;
  receipt: SummaryReceipt | null;
  /** It came on a link that has since closed, however recent it is (#15736). */
  earlier?: boolean;
}

/** A reading of this machine taken for one `host.list` call (#18475). */
export interface LocalReading {
  summary: HostMetricsSummary;
  receipt: SummaryReceipt;
}

/** How long a held sample must stay fresh to answer a call asking for this machine's load. */
const HELD_LOAD_MARGIN_MS = 3_000;

function aheadBy(stamp: ElapsedStamp, ms: number): ElapsedStamp {
  return { wall: stamp.wall + ms, mono: stamp.mono + ms };
}

/** A held sample that already answers a call asking for this machine's load: fresh, with CPU measured. */
function answersLoad(
  summary: HostMetricsSummary | null,
  receipt: SummaryReceipt | null,
  now: ElapsedStamp
): boolean {
  if (!summary || typeof summary.cpuPercent !== "number") return false;
  return !sampleFreshness(summary, receipt, now).stale;
}

/** One host as this Shell observes it: its registry entry, its link, its last summary. */
export interface ObservedHost {
  hostId: HostId;
  name: string;
  connection: HostConnectionState;
  lastSeenAt: number | null;
  summary: HostMetricsSummary | null;
  /** When `summary` arrived and what its frame proved about its age; absent, only its timestamp says. */
  summaryReceipt?: SummaryReceipt | null;
  /**
   * Whether `summary` came on the link open now (#15736): false for one an
   * earlier link brought, kept across the reconnect; absent when unknown.
   */
  summaryFromCurrentLink?: boolean;
  /** The build its last handshake named, kept after the link goes. */
  lastHandshake?: HostHandshakeInfo | null;
  /** The person disconnected it and nothing has dialled it since. */
  disconnectedByPerson?: boolean;
}

/**
 * This machine's own projects as its assistants reach them (#14024): through
 * `host.call` under this machine's own id, in process, through the same gates
 * a host's projects are reached through.
 */
export interface LocalHostReach {
  /** This machine's name, as its assistants' prompts and notices say it. */
  name(): string;
  /** Its projects, most used first. */
  projects(): Promise<readonly HostProjectSummary[]>;
  /**
   * The latest sample of this machine, or null where none is held or the
   * platform can't be measured. Reading it never starts sampling.
   */
  latestSummary?(): HostMetricsSummary | null;
  /** When this machine took that sample, on its own clocks. */
  summaryReceipt?(summary: HostMetricsSummary): SummaryReceipt | null;
  /**
   * One reading of this machine taken for the asking (#18475), within a fixed
   * budget and leaving nothing sampling; null when none came. Absent where
   * the contract has no platform for this machine.
   */
  sampleLoad?(): Promise<LocalReading | null>;
  relayCall(request: RelayCallRequest): Promise<McpCallAnswer>;
  /** Stops one of its relayed calls (#17985); false when it couldn't. Absent, nothing stops one. */
  cancelCall?(helpSessionId: string, callId: string): boolean;
  /** A throwaway tool on this machine (#14446); absent, it runs none. */
  throwawayCall?(payload: ThrowawayCallPayload): Promise<ThrowawayCallAnswer>;
  /** Its workers and assistants, as `host.list` shows them with `includeAgents` (#14160). */
  agents?(options: { projectId?: string }): Promise<AgentDirectory>;
  /** `terminal.getStatus` in several of its projects, for `host.status` (#16191). */
  status?(payload: StatusPayload): Promise<ProjectStatusAnswer[]>;
}

/** The run a help session is answering in, as `host.call` pins what it arms to. */
export interface OpenRun {
  projectId: string;
  slot: number;
  sessionId: string;
  terminalId: string;
  launchGeneration: number;
  /**
   * The conversation its lane runs, as main minted it (#17919): a host holds
   * what the run makes there under it, so the conversation resumed keeps it.
   */
  conversationOwnershipId?: string;
  /**
   * A global assistant session that isn't coordinating (#18143): its calls
   * are held to the standby reads and carry no conversation, so no host binds
   * it to one while it can't act.
   */
  standby?: true;
}

/**
 * What a session that answers in no run here lacks (#18164), as observed: its
 * session ended, it isn't the assistant running in its pane, a window on
 * another machine holds it, no window of its project here shows it, or its
 * terminal isn't running.
 */
export type HostCallerRefusal =
  | "ended"
  | "replaced"
  | "remote-view"
  | "no-window"
  | "terminal-down";

export interface HostCallRuntimeDeps {
  /** The lane a live help session was provisioned for; null once it is revoked or ending. */
  getSessionLane(helpSessionId: string): { projectId: string; slot: number } | null;
  /**
   * The run a help session is answering in right now, when it is the running
   * assistant of its lane in one of this machine's own views. Otherwise what
   * it lacks, such as a session its lane replaced or an assistant a remote
   * Shell's view runs here; null says only that it has no run.
   */
  callerRun(helpSessionId: string): OpenRun | HostCallerRefusal | null;
  /** Read at each call: the client is installed with the database and may come later. */
  client():
    | (Pick<HostControlLinkClient, "relayCall" | "throwawayCall"> &
        Partial<
          Pick<HostControlLinkClient, "throwawayRelease" | "agents" | "agentsOnOpenLink" | "status">
        >)
    | null;
  /**
   * Whether a help session's assistant works through one of this machine's own
   * views, from its provisioning, before its run is confirmed; false for one a
   * remote Shell's view runs here. Listing the host tools goes by it.
   */
  inLocalView?(helpSessionId: string): boolean;
  /** The person's per-host "assistant control" switch, read at each call (#13493). */
  controlEnabled?(hostId: HostId): boolean;
  /**
   * A call ran and was answered, on a host or this machine's other project,
   * for a schedule's run to record the workers it launched (#16169).
   */
  noteAnswered?(answer: {
    helpSessionId: string;
    hostId: HostId;
    /** The host's name as observed; null for this machine. */
    hostName: string | null;
    projectId: string;
    tool: string;
    args: Record<string, unknown>;
    structured: Record<string, unknown> | null;
    askedAt: number;
  }): void;
  /**
   * Queues a wake on a run's own notice line, the one writer that types into
   * its prompt, under its gate (#13500). Absent, hosts' notices are dropped.
   */
  queueNotice?(
    lane: { helpSessionId: string; terminalId: string; projectId: string },
    wake: LaneWake
  ): void;
  hosts(): ObservedHost[];
  /**
   * Whether a project of this machine has a running Assistant, which hears its
   * waits instead of a global agent watch naming no project (#18279).
   */
  localProjectHasAssistant?(projectId: string): boolean;
  /**
   * This machine's own projects (#14024): `host.list` names them first, as
   * `local`, and `host.call` reaches them there. Absent, `local` is no host.
   */
  local?: LocalHostReach;
  /** A connected host's projects, most used first: the projectIds `host.call` takes. */
  listHostProjects?(hostId: HostId): Promise<readonly HostProjectSummary[]>;
  /**
   * Dials a host this Shell holds no link to, as `host.call` would, settling
   * once it is connected or `timeoutMs` pass, whichever is first; one the
   * person disconnected is left alone.
   */
  connect?(hostId: HostId, timeoutMs: number): Promise<unknown>;
  /**
   * The Shell's one attempt per host to bring back a host whose link is down
   * (#16170), joined by every caller. Absent, `host.bringBack` is unsupported.
   */
  bringBack?(hostId: HostId): Promise<HostBringBackAnswer>;
  /**
   * Starts an agent CLI's own sign-in on a connected host in the window
   * showing the calling assistant, and waits until that window opens it
   * (#18197). Absent, `host.startAgentSignIn` is unsupported.
   */
  startAgentSignIn?(request: {
    helpSessionId: string;
    hostId: HostId;
    hostName: string;
    agentId: string;
    signal?: AbortSignal;
  }): Promise<SignInOfferAnswer>;
  /**
   * Hands runs on this machine to the person's Trash review in the Canopy
   * window, nothing ticked (#18494), answered once that window has it to show.
   * Absent, `host.reviewTrash` is unsupported.
   */
  offerTrashReview?(runs: HostReviewTrashArgs["runs"]): Promise<"ok" | "canopy_off" | "no_window">;
  /**
   * The Shell's reader of a connected host's SSH host keys (#18258), the one
   * Settings → Hosts reads through; null or absent, `host.sshHostKeys` is unsupported.
   */
  sshHostKeys?(): Pick<HostSshHostKeysService, "read"> | null;
  /**
   * Puts a host's question about one of this Shell's relayed calls to the
   * person, in the window of the assistant that made it (#13501), showing the
   * host's own preview. Null when it couldn't be asked there; absent, no host
   * is ever answered.
   */
  askApproval?(ask: RelayApprovalQuestion): Promise<WindowApprovalAnswer | null>;
  /**
   * Whether a help session's assistant runs its call to `calledActionId`
   * with Daintree's confirmations skipped here (#15698, #16752): the person's
   * own preference on this machine, read at each ask, never anything a host
   * says. Absent, or throwing, every relayed call that would ask still asks.
   */
  confirmationsSkipped?(helpSessionId: string, calledActionId: string): boolean;
  /**
   * "Don't ask again for this kind of action" for a dialog about a help
   * session's call to `calledActionId` (#16752): this machine's preference
   * for that session's assistant, never a host's. Null when it can't be
   * offered; absent, or throwing, nothing is.
   */
  prepareDelegation?(
    helpSessionId: string,
    calledActionId: string
  ): PreparedAssistantDelegation | null;
  /**
   * Whether a help session's assistant may run its call to `calledActionId`
   * unasked once the view holding the pane finds it that pane's next own
   * fallback step (#17917): this machine's own preference, read at each
   * dispatch. Absent, or throwing, the call asks.
   */
  checksNextFallback?(helpSessionId: string, calledActionId: string): boolean;
  /**
   * Makes sure one of this machine's projects is on a host, with no window
   * (#14140): the Shell's switch service. Absent, no project is ever brought.
   */
  ensureProject?(request: AssistantEnsureRequest): Promise<HostEnsureAnswer>;
  /** The Shell's client for a host's named settings (#14167). Absent, `host.settings` reaches none. */
  settingsClient?: HostSettingsRequestDeps["client"];
  /**
   * Puts a `host.settings` change to the person in the calling assistant's
   * window. Null when it couldn't be asked; absent, no change is ever applied.
   */
  askSettingsApproval?: HostSettingsRequestDeps["askApproval"];
  /**
   * Hears hosts' links, the host list and summaries as they already arrive,
   * for `host.watch` (#14463); subscribed only while a watch is armed, or
   * while `host.list` waits for a host it dialed to send its first summary.
   * It never dials, holds or wakes a host. Absent, no watch is armed.
   */
  watchHosts?(listener: HostWatchListener): () => void;
  /**
   * Hears this machine's and its hosts' agents starting to wait, for
   * `host.watch` on agents (#16188); subscribed only while one is armed. It
   * never dials, holds or wakes a host. Absent, no agent watch is armed.
   */
  watchAgents?(listener: AgentWaitingListener): () => void;
  /**
   * Plugins' notifications marked for an assistant, for `host.watch` on them
   * (#18154): loaded the first time a run arms for them or reads one. Absent,
   * neither is offered.
   */
  pluginNotifications?(): Promise<AssistantPluginNotifications>;
  /**
   * A host's agent terminals as it lists them, over a link already up; it
   * never dials a host. What tells agents this Shell's assistants launched
   * there from ones that ended (#16492). Absent, no launch holds a link.
   */
  listAgentTargets?(hostId: HostId): Promise<HostFleetTargetList>;
  now?: () => number;
  /** This machine's clocks, for how old a sample is; `now` and the monotonic clock by default. */
  clock?: () => ElapsedStamp;
  newId?: () => string;
}

const ERROR_MESSAGE = "Hosts can't be reached right now.";
const NOT_ELIGIBLE_MESSAGE =
  "Only a Daintree Assistant running on this machine can reach its hosts.";
/**
 * What a refused caller is told it lacks (#18164), as the check saw it:
 * fixed words, since refusals reach the audit log.
 */
const CALLER_REFUSAL_MESSAGES: Record<HostCallerRefusal, string> = {
  ended: "This assistant session is ending or was revoked, so it can't call host tools.",
  replaced:
    "This session isn't the assistant running in its pane right now, so it can't call host tools.",
  "remote-view":
    "This assistant is attached to a window on another machine, so it can't call this machine's host tools.",
  "no-window":
    "This assistant isn't attached to a window of its project on this machine, which host tools need. Retry once it is.",
  "terminal-down":
    "Daintree sees no running terminal for this assistant, so it can't call host tools.",
};

/**
 * Calls whose notices this Shell still waits for (#13500). Past this a call
 * asking for one is refused, never a watch already taken forgotten (#14459).
 */
const MAX_NOTICE_PINS = 256;
/**
 * Calls whose watch is over, the oldest forgotten first: a notice already on
 * its way still lands, and their callIds still name them.
 */
const MAX_SETTLED_PINS = 256;
/** What a call refused for want of room to follow its notices is told to wait. */
const NOTICE_ROOM_RETRY_MS = 60_000;
/**
 * How long a call's notices are taken, and keep its host's link open when
 * nothing else does: as long as its host holds what the call made.
 */
const NOTICE_PIN_TTL_MS = RELAY_NOTICE_WINDOW_MS;
/** Notices already queued, remembered so a host's resend is typed once. */
const MAX_SEEN_NOTICES = 1024;
/** How often a host is asked which agents it lists while ones launched from here may run there. */
const LAUNCHED_AGENTS_READ_MS = 30_000;
/** How long that list may take; a read that doesn't answer lets nothing go. */
const LAUNCHED_AGENTS_READ_TIMEOUT_MS = 10_000;
/** Host terminals whose recent prompts from here are remembered, for superseding. */
const MAX_PROMPTED_TERMINALS = 512;
/** First sends whose time a resend reports under (#16169); the oldest go first. */
const MAX_CALL_TIMES = 512;
/** Calls whose cancel went out, remembered past their answer for a host's dispatch still on its way. */
const MAX_CANCELLED_CALLS = 256;
/**
 * Prompts remembered per host terminal, newest kept: ones that ran apart from
 * ones still unanswered, so a burst of calls refused later never pushes out
 * the evidence that one ran.
 */
const MAX_RAN_PROMPTS_PER_TERMINAL = 4;
const MAX_PENDING_PROMPTS_PER_TERMINAL = 32;
/** How long `host.list` waits for a connected host to name its projects. */
const PROJECTS_READ_MS = 5_000;
/** How long the global assistant's launch waits for any one host's projects (#14547). */
const INVENTORY_READ_MS = 1_500;
/** How long `host.list` waits for a host it dials to connect. */
const LIST_CONNECT_MS = 8_000;
/** How long `host.list` then waits for the new link's first summary (#15736). */
const FIRST_SAMPLE_MS = 1_500;
/** Hosts' directories kept by host and project filter, for a read that fails (#14455). */
const LAST_AGENTS_MAX = 64;

/** What the person at this Shell is asked about one of its relayed calls. */
export interface RelayApprovalQuestion {
  hostId: HostId;
  helpSessionId: string;
  actionId: string;
  args: Record<string, unknown>;
  subject?: string;
  lines: string[];
  /**
   * The latest the dialog may hold, on this machine's clock (#15699): inside
   * the host's own wait for the answer. Absent from a host too old to say.
   */
  holdUntil?: number;
  /** "Don't ask again for this kind of action", for the tool the assistant called (#16752). */
  delegation?: McpDelegationOffer;
}

/** A relayed call out to a host right now, and the run here that made it. */
interface CallInFlight {
  hostId: HostId;
  helpSessionId: string;
  /** Null for a throwaway call (#14446), which no host ever asks about. */
  projectId: string | null;
  tool: string;
  args: Record<string, unknown>;
  /** The tier it was sent at, which the host holds a resend of it to. */
  tier: "core" | "full";
  run: OpenRun;
  /**
   * A host asked about it, or ran it under the skip preference, once already:
   * an approval or a skip is for the call, not each ask or dispatch.
   */
  asked: boolean;
  /** It runs under the skip preference (#15698), so a resend that joins it later does too. */
  skipped: boolean;
  /**
   * Tells each `host.call` send still out for it that it ran under the skip
   * preference, for that send's audit record (#15698).
   */
  skipNotes: Set<() => void>;
  /** Sends of it still out, a resend's included; the record goes with the last. */
  sends: number;
  /** One of its sends was cancelled (#17985): nothing asked about it is approved after. */
  cancelled: boolean;
}

/** A host's dispatch into this Shell's view, naming one of this Shell's own calls. */
interface RelayedDispatch {
  callId: string;
  helpSessionId: string;
  projectId: string;
  actionId: string;
  args: unknown;
}

/**
 * The confirm-gated actions a host may ask this Shell to approve (#13501):
 * the ones its own form of the action can preview with no view there.
 */
const RELAY_APPROVABLE: ReadonlySet<string> = new Set(["worktree.delete"]);

/**
 * The global Assistant's close of finished agents it didn't launch (#16750),
 * by the action a host asks about and the tool the call must have been: one
 * owned close, asked about as the close it stands in for, or a batch asked
 * about whole. Only a host's ask that says how it read each stop is one of
 * these, and only about a call the global Assistant made.
 */
const GLOBAL_CLOSE_ASKS: ReadonlyMap<string, string> = new Map([
  ["terminal.close", ASSISTANT_GLOBAL_CLOSE_TOOL],
  ["terminal.closeMany", "terminal.closeMany"],
]);

/** What a host's MCP server runs a call with: its arguments less the request's own keys. */
function relayedActionArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { _meta: _ignored, requestKey: _requestKey, ...actionArgs } = args;
  return actionArgs;
}

/**
 * The action a call runs on the host, with exactly its arguments: its own
 * tool as sent, or the action an `*Owned` tool stands in for, rebuilt from
 * the id and the fields it forwards just as the host's server rebuilds it.
 */
function actionHashesOf(call: CallInFlight, actionId: string): string | null {
  const owned = Object.hasOwn(OWNED_RESOURCE_TOOLS, call.tool)
    ? OWNED_RESOURCE_TOOLS[call.tool]
    : undefined;
  // An owned tool's arguments are always rebuilt, even one that delegates to itself.
  if (owned === undefined) {
    return call.tool === actionId
      ? canonicalArgsHash(actionId, relayedActionArgs(call.args))
      : null;
  }
  if (owned.executor !== "renderer" || owned.delegateTo !== actionId || owned.reveals === true) {
    return null;
  }
  const id = call.args[owned.idArg];
  if (typeof id !== "string") return null;
  const delegateArgs: Record<string, unknown> = {};
  for (const key of owned.forwardArgs ?? []) {
    if (Object.hasOwn(call.args, key)) delegateArgs[key] = call.args[key];
  }
  delegateArgs[owned.delegateIdArg ?? owned.idArg] = id;
  return canonicalArgsHash(actionId, delegateArgs);
}

/**
 * Whether two sends under one callId are the same call, which the host runs
 * once for both: its ledger's own identity, the arguments whole.
 */
function sameCall(
  a: Pick<CallInFlight, "tool" | "projectId" | "tier" | "args">,
  b: Pick<CallInFlight, "tool" | "projectId" | "tier" | "args">
): boolean {
  return (
    a.tool === b.tool &&
    a.projectId === b.projectId &&
    a.tier === b.tier &&
    canonicalArgsHash(a.tool, a.args) === canonicalArgsHash(b.tool, b.args)
  );
}

/** Whether a host is running exactly this call: the same action with the same arguments. */
function runsAsCall(call: CallInFlight, actionId: string, args: unknown): boolean {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  const expected = actionHashesOf(call, actionId);
  return expected !== null && canonicalArgsHash(actionId, args) === expected;
}

/**
 * Whether a host's ask is about exactly the call this Shell made: the same
 * action with the same arguments, or the plain action an owned tool stands
 * in for, on the same id and nothing else.
 */
function asksAboutCall(call: CallInFlight, payload: RelayApprovePayload): boolean {
  const closeTool = GLOBAL_CLOSE_ASKS.get(payload.actionId);
  if (closeTool !== undefined) {
    if (
      payload.closeClass === undefined ||
      call.tool !== closeTool ||
      !isGlobalAssistantId(call.run.projectId)
    ) {
      return false;
    }
  } else if (payload.closeClass !== undefined || !RELAY_APPROVABLE.has(payload.actionId)) {
    return false;
  }
  if (canonicalArgsHash(payload.actionId, payload.args) !== payload.argsHash) return false;
  return runsAsCall(call, payload.actionId, payload.args);
}

/** A call that may arm notices on its host, and the run here that made it. */
interface NoticePin {
  hostId: HostId;
  run: OpenRun;
  armedAt: number;
  /** `terminal.notifyWhenIdle`'s note, kept here rather than read back from the host. */
  note?: string;
  /** The host terminals it asked about: named by its arguments, or a launch's result. */
  terminalIds: string[];
  /** Terminals with nothing more to follow: their notice came, or none was armed. */
  noticed: Set<string>;
  /** The host answered it, so it holds a record of the call (#13930). */
  answered?: boolean;
}

/**
 * The host answered a call: it holds a record of it. A launch names the
 * terminal it made only in its result, and a batch says which items ran:
 * one refused armed nothing.
 */
function noteAnswered(
  pin: NoticePin,
  result: Extract<McpCallAnswer, { status: "done" }>["result"]
): void {
  pin.answered = true;
  const learn = (terminalId: unknown): void => {
    if (typeof terminalId === "string" && !pin.terminalIds.includes(terminalId)) {
      pin.terminalIds.push(terminalId);
    }
  };
  learn(result.structured?.terminalId);
  // `terminal.notifyWhenIdle` on a terminal not working answers now and arms nothing.
  if (result.structured?.armed === false) {
    for (const terminalId of pin.terminalIds) pin.noticed.add(terminalId);
  }
  const items: unknown = result.structured?.results;
  if (!Array.isArray(items)) return;
  for (const item of items as unknown[]) {
    if (item === null || typeof item !== "object") continue;
    const { target, ok, result: value } = item as Record<string, unknown>;
    if (ok === false) {
      pin.terminalIds = pin.terminalIds.filter((terminalId) => terminalId !== target);
    } else if (ok === true && value !== null && typeof value === "object") {
      learn((value as Record<string, unknown>).terminalId);
    }
  }
}

/** The host terminals a call asking for notices names, as far as its arguments say. */
function noticeTargets(tool: string, args: Record<string, unknown>): string[] {
  if (tool === "terminal.sendCommandMany" && Array.isArray(args.sends)) {
    return args.sends
      .map((send) => (send as { terminalId?: unknown } | null)?.terminalId)
      .filter((id): id is string => typeof id === "string");
  }
  return typeof args.terminalId === "string" ? [args.terminalId] : [];
}

/** A prompt sent from here to a host terminal; until its call answers, it may not have run. */
interface PromptMark {
  at: number;
  callId: string;
  /** The help session whose call it was. */
  sessionId: string;
  ran: boolean;
}

/** What a call settles as, once its host has answered or not. */
interface NotedCall {
  /** The host ran it, or may have; `result` when it answered with one. */
  ran(result?: Extract<McpCallAnswer, { status: "done" }>["result"]): void;
  /** The host is known not to have run it. */
  notRun(): void;
}

const NOTHING_NOTED: NotedCall = { ran: () => {}, notRun: () => {} };

/**
 * What a throwaway answer shows about the session's runs on a host (#15878).
 * An `unknown` or `conflict` answer, a failed close or send, and a refusal of
 * a resend show nothing: what may still be going stays held until its time is up.
 */
function noteThrowawayAnswer(
  session: ThrowawaySession,
  hostId: HostId,
  call: HostThrowawayCall,
  callId: string,
  answer: ThrowawayCallAnswer,
  holdsLaunch: boolean
): void {
  if (call.tool === THROWAWAY_LAUNCH_TOOL) {
    if (answer.status === "done") session.observe(hostId, answer.result.run, callId);
    else if (answer.status === "failed" || (answer.status === "refused" && holdsLaunch)) {
      session.launchFailed(callId);
    }
    return;
  }
  if (answer.status === "done") session.observe(hostId, answer.result.run);
  else if (
    answer.status === "failed" &&
    (answer.reason === "not-found" || answer.reason === "exited")
  ) {
    session.runOver(hostId, call.args.runId);
  }
}

function trimMarks(marks: readonly PromptMark[]): PromptMark[] {
  const kept = new Set([
    ...marks.filter((mark) => mark.ran).slice(-MAX_RAN_PROMPTS_PER_TERMINAL),
    ...marks.filter((mark) => !mark.ran).slice(-MAX_PENDING_PROMPTS_PER_TERMINAL),
  ]);
  return marks.filter((mark) => kept.has(mark));
}

/**
 * The host terminals a prompt, or keys with `notify`, makes an undelivered
 * notice about stale: typed after it, the notice would read as its answer.
 */
function promptTargets(tool: string, args: Record<string, unknown>): string[] {
  if (tool === "terminal.sendCommandMany" && Array.isArray(args.sends)) {
    return args.sends
      .map((send) => (send as { terminalId?: unknown } | null)?.terminalId)
      .filter((id): id is string => typeof id === "string");
  }
  const single =
    NOTIFY_PROMPT_TOOLS.has(tool) || (NOTIFY_KEY_TOOLS.has(tool) && args.notify === true);
  return single && typeof args.terminalId === "string" ? [args.terminalId] : [];
}

/** Insert as newest, dropping the oldest once the map holds more than `max`. */
function remember<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value!);
}

const CONTROL_OFF_DETAIL =
  "Assistant control is turned off for this host in this Shell's host settings. Only the person can turn it on.";
const CALL_NO_HOST_DETAIL = "This Shell has no host with that id. List the hosts it knows.";
const CALL_OWN_PROJECT_DETAIL =
  "That is this assistant's own project, so nothing was run. Call its tools directly; local reaches this machine's other projects.";
const CALL_GLOBAL_WITHHELD_DETAIL =
  "The global assistant can't do that in a project, so nothing was run. Beyond reads, it prompts, presses keys in and interrupts agents with the owned tools, closes finished ones with `terminal.closeOwned` or `terminal.closeMany`, applies an update Claude Code offers with `terminal.applyClaudeUpdateOwned`, and restarts or deletes only what it launched there. Ask the user to do it.";
/** Why a global assistant session that isn't coordinating was refused (#18143). */
function notCoordinatingDetail(slot: number): string {
  const name = isGlobalAssistantSlot(slot)
    ? `Global assistant session ${globalAssistantSessionNumber(slot)}`
    : "This global assistant session";
  return `${name} isn't coordinating, so it acts on no worker: the coordinating session leads the work, and holds what this one launched before. Nothing was sent. It can still read with ${[...GLOBAL_STANDBY_TOOLS].join(", ")}. The person can hand coordination to it from the Assistant panel.`;
}
/** Why a global assistant session that isn't coordinating starts no sign-in (#18197). */
function notCoordinatingSignInDetail(slot: number): string {
  const name = isGlobalAssistantSlot(slot)
    ? `Global assistant session ${globalAssistantSessionNumber(slot)}`
    : "This global assistant session";
  return `${name} isn't coordinating, so it starts nothing on hosts and no sign-in was started. The person can hand coordination to it from the Assistant panel.`;
}
function notCoordinatingReviewDetail(slot: number): string {
  const name = isGlobalAssistantSlot(slot)
    ? `Global assistant session ${globalAssistantSessionNumber(slot)}`
    : "This global assistant session";
  return `${name} isn't coordinating, so nothing was handed to the person. The person can hand coordination to it from the Assistant panel.`;
}
const REVIEW_TRASH_GLOBAL_ONLY_DETAIL =
  "Only the global Assistant hands runs to the person's Trash review. Close what you launched with terminal.closeOwned.";
const REVIEW_TRASH_LOCAL_ONLY_DETAIL =
  "Only this machine's runs (hostId \"local\") go to a Trash review for now. Ask the person to trash a host's runs from Canopy themselves.";
const REVIEW_TRASH_UNSUPPORTED_DETAIL =
  "This Daintree can't show a Trash review. Ask the person to trash the runs from Canopy themselves.";
const REVIEW_TRASH_CANOPY_OFF_DETAIL =
  "Canopy isn't on on this computer, so there's nowhere to show the review. Ask the person to turn it on in Settings > Canopy, or to trash the runs themselves.";
const REVIEW_TRASH_NO_WINDOW_DETAIL =
  "Canopy's window didn't open, so nothing was shown. Try again, or ask the person to open Canopy.";
const REVIEW_TRASH_OK_DETAIL =
  "Canopy shows the person the runs it lists, none ticked; any it doesn't list are left out there. They choose what goes to the Trash, and you aren't told what they chose: read terminal.list or host.status later.";
const CALL_AMBIGUOUS_DETAIL =
  "No answer came back, so the call may have reached the host and run. Resend it under this callId, which never runs it twice.";
const CALL_NOT_SENT_DETAIL =
  "The host can't be reached right now, so nothing was sent. Try again once it is back.";
const CALL_RESEND_DISCONNECTED_DETAIL =
  "The host can't be reached right now. Resend under the same callId once it is back; it never runs twice.";
const CALL_UNKNOWN_DETAIL =
  "The host no longer holds a record of this callId, so it may or may not have run. Check what it would have changed before running it again as a new call.";
/** What a call cancelled before its tool ran answers (#17985): an answer, saying nothing ran. */
const CALL_CANCELLED_BEFORE_RESULT: HostCallInnerResult = {
  isError: true,
  structured: { code: "CANCELLED", dispatched: false },
  text: "The call was cancelled before it reached the tool, so nothing ran.",
};
const CALL_CANCELLED_AFTER_DETAIL =
  "The call was cancelled after it reached the tool. The host told the tool to stop, but it may have acted first. A resend under this callId reads this same answer.";
const CALL_RESEND_CANCELLED_DETAIL =
  "This resend was cancelled before it went out, so it says nothing about the call: it may have run. Resend under this callId to read what the host did; it never runs twice.";
const CALL_CANCEL_UNCONFIRMED_DETAIL =
  "The call was cancelled after it was sent, and the host didn't confirm it stopped: an older host runs a call until it is done or out of time. It may have run. Resend under this callId to read what it did; it never runs twice.";
const CALL_CONFLICT_DETAIL =
  "That callId was already used for a different call. Resend only the exact call it named, or make a new call.";
const CALL_ID_TAKEN_DETAIL =
  "That newCallId already names another call here. Nothing was sent; pick a fresh one.";
const CALL_TOO_LARGE_DETAIL = "The call's arguments are too large to send. Nothing was sent.";
const THROWAWAY_TOOLS_DETAIL = `A throwaway target takes only these tools, with these args: ${HOST_THROWAWAY_TOOL_SIGNATURES}. Nothing was sent; project tools need a projectId.`;
const THROWAWAY_REFUSAL_DETAILS: Record<
  Exclude<HostThrowawayRefusal, "control-off">,
  { code: Exclude<HostControlOutcomeCode, "ok">; detail: string }
> = {
  "throwaway-off": {
    code: "unsupported",
    detail:
      "That machine doesn't run throwaway agents: it has them off or can't run them yet. Nothing was run.",
  },
  "expiry-unsupported": {
    code: "unsupported",
    detail:
      "That machine runs an older Daintree that can't end a run on a time limit. Nothing was run.",
  },
};
/** A throwaway tool that ran and failed, as the tool error it reads like. */
const THROWAWAY_FAILURE_MESSAGES: Record<HostThrowawayFailure, string> = {
  "not-found":
    "No run of this assistant's has that runId. It may have been closed, or passed its time limit.",
  exited: "The run's process has ended, so nothing was typed.",
  "launch-failed": "The agent couldn't be launched.",
  "input-failed": "The input couldn't be typed into the run.",
  "close-failed": "The run couldn't be closed. Its process may still be running.",
  "output-unavailable":
    "The run's screen couldn't be read, so its output wasn't checked; this is not an empty screen. Nothing was typed or relaunched. Read it again, or check its status.",
};
const CALL_SENDER_REFUSED_DETAIL =
  "The host refused this Shell's identity on the current connection. Try again shortly.";
const CALL_RATE_LIMITED_DETAIL = "Too many calls in a short time. Retry after retryAfterMs.";
const CALL_NOTICES_FULL_DETAIL =
  "This Shell already waits on notices from as many calls as it can follow. Nothing was sent. Retry after retryAfterMs, once some have come, or make the call without asking for a notice.";
const ENSURE_LOCAL_DETAIL =
  "The project is already on this machine. Name a host from the host list to bring it to.";
const ENSURE_UNAVAILABLE_DETAIL = "This Shell can't bring projects to its hosts right now.";
const ENSURE_HOST_REFUSED_DETAIL =
  "The host refuses work for other machines' assistants: its own setting is off. Nothing was changed there.";
const ENSURE_DISCONNECTED_DETAIL =
  "The host can't be reached right now. Call again once it is back; what was already made is found, not made twice.";
const ENSURE_AMBIGUOUS_DETAIL =
  "No clear answer came back. Call again with the same arguments: what was made is found, never made twice.";
const ENSURE_REFUSED_DETAIL =
  "A step was refused: worktreePath must be one of this project's worktrees, and the host's folder must still be free. Nothing more was done.";
const RELAY_REFUSAL_DETAILS: Record<
  RelayRefusal,
  { code: Exclude<HostControlOutcomeCode, "ok">; detail: string }
> = {
  "control-off": {
    code: "policy_rejected",
    detail:
      "The host refuses tools run for other machines' assistants: its own setting is off. Nothing was run.",
  },
  "no-project": {
    code: "not_found",
    detail:
      "The host has no project with that id. Nothing was run. The host list names its projects.",
  },
  // A relay session that failed to open, or a refusal this build doesn't know, answers the
  // same, so the server is something to check.
  "server-off": {
    code: "unsupported",
    detail:
      "Nothing was run: the host didn't take the call. Check that its Daintree MCP server is on: Settings → Integrations → MCP server on that host.",
  },
};

/** The same refusals for one of this machine's own projects (#14024), which needs no consent here. */
const LOCAL_REFUSAL_DETAILS: Partial<
  Record<RelayRefusal, { code: Exclude<HostControlOutcomeCode, "ok">; detail: string }>
> = {
  "no-project": {
    code: "not_found",
    detail:
      "This machine has no project with that id. Nothing was run. The host list names its projects.",
  },
  "server-off": {
    code: "unsupported",
    detail:
      "Nothing was run: this machine didn't take the call. Check that its Daintree MCP server is on: Settings → Integrations → MCP server on this machine.",
  },
};

/** Room past what a tool asks for, for its own dispatch and its answer to come back. */
const RELAY_RUN_MARGIN_MS = 30_000;
/**
 * Least a relayed project call is given (#15699): the host's wait on a whole
 * confirmation here, from queueing to a full decision window once it is on
 * screen, then the room past it. The host's own waits end inside it.
 */
const RELAY_MIN_RUN_MS = MCP_REMOTE_DISPATCH_TIMEOUT_MS + RELAY_RUN_MARGIN_MS;
/** Least a throwaway call is given: it never asks anyone, so a dispatch and the trip. */
const THROWAWAY_MIN_RUN_MS = 90_000;
/** Runs a create, a setup wait and a launch in sequence on its host (#15738). */
const LAUNCH_IN_NEW_WORKTREE_TOOL = "agent.launchInNewWorktree";
/** Asks the person, then waits for a pane's empty prompt to type `/restart` (#17908). */
const CLAUDE_UPDATE_TOOL = "terminal.applyClaudeUpdateOwned";
/** How much longer than the host's own deadline the Shell waits for the answer. */
const RELAY_ANSWER_GRACE_MS = 15_000;

/**
 * How long a relayed call may run on its host: above the longest wait the
 * call's own arguments ask for, so a long check or a held reply isn't cut off
 * and reported as lost.
 */
export function relayRunMs(
  tool: string,
  args: Record<string, unknown>,
  minMs: number = RELAY_MIN_RUN_MS
): number {
  let wanted = 0;
  const timeoutMs = args.timeoutMs;
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    wanted = timeoutMs;
  } else if (tool === "project.runCheck") {
    wanted = PROJECT_CHECK_DEFAULT_TIMEOUT_MS;
  }
  const replyMs =
    args.waitForReply === true
      ? (typeof args.waitSeconds === "number" && Number.isFinite(args.waitSeconds)
          ? args.waitSeconds
          : REPLY_WAIT_DEFAULT_SECONDS) * 1000
      : 0;
  if (tool === LAUNCH_IN_NEW_WORKTREE_TOOL) {
    // Its steps run one after another: the create's dispatch, the setup wait,
    // the launch's dispatch, then the reply wait.
    const setupMs =
      typeof args.setupTimeoutMs === "number" && Number.isFinite(args.setupTimeoutMs)
        ? Math.max(0, args.setupTimeoutMs)
        : LAUNCH_SETUP_WAIT_DEFAULT_MS;
    wanted = 2 * MCP_DISPATCH_TIMEOUT_MS + setupMs + replyMs;
  } else {
    // A retirement waits for its panes' processes and then on the delete's
    // confirmation, one after the other (#15737), so it is owed both.
    if (tool === WORKTREE_RETIRE_OWNED_TOOL) {
      wanted =
        (wanted > 0 ? wanted : DEFAULT_TERMINAL_EXIT_WAIT_MS) + MCP_REMOTE_DISPATCH_TIMEOUT_MS;
    }
    // An update's approval, then its wait for the empty prompt and the read
    // of Claude's answer (#17908), one after the other.
    if (tool === CLAUDE_UPDATE_TOOL) {
      wanted = MCP_REMOTE_DISPATCH_TIMEOUT_MS + CLAUDE_UPDATE_AFTER_APPROVAL_MS;
    }
    wanted = Math.max(wanted, replyMs);
  }
  return Math.min(MAX_RELAY_RUN_MS, Math.max(minMs, wanted + RELAY_RUN_MARGIN_MS));
}

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

const REFUSAL_MESSAGES = {
  NOT_ELIGIBLE: NOT_ELIGIBLE_MESSAGE,
  UNAVAILABLE: ERROR_MESSAGE,
  INVALID_ARGS:
    "That projectCursor isn't one host.list gave, or names another host or query than the call does.",
} as const;

const SAMPLE_SCOPE_MESSAGE =
  'sampleLocalLoad reads this machine alone: call host.list with hostId "local" for it.';

class RefusalError extends Error {
  constructor(
    readonly code: keyof typeof REFUSAL_MESSAGES,
    message: string = REFUSAL_MESSAGES[code]
  ) {
    super(message);
  }
}

/**
 * Cuts the hosts' directories so the whole `host.list` answer, not each
 * directory alone, stays within the agent budget the MCP result is capped to.
 * The room left by everything else is shared evenly, a directory that needs
 * less giving the rest to the others, and what each loses is counted in its
 * own `omitted`.
 */
function fitToResponse(hosts: HostListEntry[]): HostListEntry[] {
  const encoder = new TextEncoder();
  const bytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
  const envelopes = hosts.map((host) => (host.agents ? bytes({ ...host.agents, entries: [] }) : 0));
  // Each entry with a separator: a byte more than the entries take, never less.
  const needs = hosts.map((host) =>
    (host.agents?.entries ?? []).reduce((sum, entry) => sum + bytes(entry) + 1, 0)
  );
  const empty = hosts.map((host) =>
    host.agents ? { ...host, agents: { ...host.agents, entries: [] } } : host
  );
  const fitting = hosts.flatMap((host, index) => (host.agents ? [index] : []));
  let spare = AGENT_DIRECTORY_BYTES_MAX - bytes({ hosts: empty });
  if (fitting.reduce((sum, index) => sum + needs[index]!, 0) <= spare) return hosts;
  const given = new Map<number, number>();
  const byNeed = [...fitting].sort((a, b) => needs[a]! - needs[b]!);
  byNeed.forEach((index, position) => {
    const share = Math.max(0, Math.floor(spare / (byNeed.length - position)));
    const give = Math.min(needs[index]!, share);
    given.set(index, give);
    spare -= give;
  });
  return hosts.map((host, index) =>
    host.agents
      ? {
          ...host,
          agents: fitAgentDirectory(host.agents, envelopes[index]! + (given.get(index) ?? 0)),
        }
      : host
  );
}

/** A host's directory held to the entry cap its own reads keep, whatever it sent. */
function capEntries(directory: AgentDirectory): AgentDirectory {
  const over = directory.entries.length - AGENT_DIRECTORY_ENTRIES_MAX;
  return over <= 0
    ? directory
    : {
        ...directory,
        omitted: directory.omitted + over,
        entries: directory.entries.slice(0, AGENT_DIRECTORY_ENTRIES_MAX),
      };
}

function agentsKey(hostId: HostId, projectId: string | undefined): string {
  return `${hostId}\u0000${projectId ?? ""}`;
}

/**
 * What the project pages may take: their own budget, or less when the rest of
 * the answer (every host's own fields, inventory and agents) leaves less under its cap.
 */
function projectBudget(
  entries: readonly HostListEntry[],
  paged: ReadonlyMap<HostListEntry, ProjectPage>
): number {
  const rest = entries.map((entry) => {
    // Every host's directory is cut to fit after the pages (fitToResponse),
    // so each counts here as its empty envelope.
    const fields = entry.agents ? { ...entry, agents: { ...entry.agents, entries: [] } } : entry;
    const page = paged.get(entry);
    return page
      ? { ...fields, projects: [], projectInventory: inventoryOf({ ...page, projects: [] }) }
      : fields;
  });
  const restBytes = new TextEncoder().encode(JSON.stringify({ hosts: rest })).length;
  // A cut page's cursor names a different offset: a few more bytes each.
  const slack = 64 * paged.size;
  return Math.max(
    0,
    Math.min(HOST_LIST_PROJECT_BYTES_MAX, AGENT_DIRECTORY_BYTES_MAX - restBytes - slack)
  );
}

interface ProjectScope {
  /** The one host listed, from the call or its cursor; null lists every host. */
  hostId: string | null;
  pageOptions(
    hostId: string,
    capped: boolean
  ): { hostId: string; query: string | null; cursor: ProjectCursor | null; capped: boolean };
}

/**
 * The host, query and page a `host.list` call asks for. A cursor keeps the
 * host and query it was cut for; a call naming others alongside it is refused
 * rather than read one way or the other.
 */
function projectScope(args: HostListArgs): ProjectScope {
  const cursor = args.projectCursor === undefined ? null : decodeProjectCursor(args.projectCursor);
  if (args.projectCursor !== undefined) {
    if (
      cursor === null ||
      (args.hostId !== undefined && args.hostId !== cursor.hostId) ||
      (args.projectQuery !== undefined && args.projectQuery !== cursor.query)
    ) {
      throw new RefusalError("INVALID_ARGS");
    }
  }
  const query = cursor ? cursor.query : (args.projectQuery ?? null);
  return {
    hostId: cursor ? cursor.hostId : (args.hostId ?? null),
    pageOptions: (hostId, capped) => ({
      hostId,
      query,
      cursor: cursor?.hostId === hostId ? cursor : null,
      capped,
    }),
  };
}

/** Settles with `work`, or with `fallback` once `ms` pass; the timer never outlives it. */
function withinMs<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function observedConnection(state: HostConnectionState): HostListEntry["connection"] {
  return state.status === "connected" || state.status === "connecting"
    ? state.status
    : "disconnected";
}

/**
 * What this Shell's assistants reach its hosts through (#13493): `host.list`
 * to see them, `host.call` to run a host's own tools there. The caller is
 * always a help session id the MCP transport bound to its bearer, and any
 * live assistant on this machine qualifies, with nothing to enroll; a revoked
 * session, a pane or an external key gets nothing, whatever its tier. Each
 * host also needs the person's control switch on. Delegating to a host's
 * assistant is agent messaging run through `host.call` (#13496), so the
 * notices and approvals those calls arm come back here too.
 */
export class HostCallRuntime implements HostControlRuntimeHandle {
  private readonly now: () => number;
  private readonly clock: () => ElapsedStamp;
  private readonly newId: () => string;
  /** Relayed calls out to each host right now, for the host's dialogs to be believed by. */
  private readonly callsOut = new Map<HostId, number>();
  /** Calls whose notices this Shell still waits for, by callId (#13500). */
  private readonly noticePins = new Map<string, NoticePin>();
  /** Calls whose watch is over, by callId, kept apart so they never crowd out one still waited for (#14459). */
  private readonly settledPins = new Map<string, NoticePin>();
  /** Relayed calls out right now, by callId, for a host's ask about one to be checked against (#13501). */
  private readonly callsInFlight = new Map<string, CallInFlight>();
  /** Notices already queued, by host and noticeId. */
  private readonly seenNotices = new Map<string, true>();
  /** Recent prompts sent from here to each host terminal, by host and terminal. */
  private readonly prompted = new Map<string, PromptMark[]>();
  /** When each call was first sent, by host, session and call, so its answer got later still dates from then. */
  private readonly callTimes = new Map<string, number>();
  /** By host, help session and callId: calls whose cancel went to their host (#17985). */
  private readonly cancelledCalls = new Map<string, true>();
  /** Each help session's throwaway runs on hosts, to hold their links and release them when it ends. */
  private readonly throwawaySessions = new Map<string, ThrowawaySession>();
  /** Agents this Shell's assistants launched on hosts, to hold their links while they may run (#16492). */
  private readonly launchedAgents = new LaunchedAgents(
    () => this.clock().mono,
    RELAY_NOTICE_WINDOW_MS
  );
  /** Each host's latest read of the agents it lists, for those launches: when it started, and its end while out. */
  private readonly launchedAgentReads = new Map<HostId, { at: number; end: (() => void) | null }>();
  /**
   * Hosts each help session asked to hold a message for a worker (#16187), or
   * reached a project's plugin agent tools on (#18256), so its end reaches
   * them: a held message is never typed after it, and a plugin grant there
   * goes with it.
   */
  private readonly sessionEndHosts = new Map<string, Set<HostId>>();
  /**
   * Each global session's acting calls in flight, stopped together when
   * coordination leaves it (#18143). Made at its first such call and dropped
   * once used, so a session given coordination back starts with a new one.
   */
  private readonly standDowns = new Map<string, AbortController>();
  private disposed = false;
  /** `host.list`'s waits for a dialed host's first summary, each ended at once by dispose. */
  private readonly sampleWaits = new Set<() => void>();
  private readonly settingsRequests: HostSettingsRequests;
  private readonly hostWatches: HostWatches;
  /** Each host's last directory read, by project filter, oldest first. */
  private readonly lastAgents = new Map<string, AgentDirectory>();
  /** Bumped each time a host's directories are forgotten, so a read begun before isn't kept. */
  private readonly agentsEpochs = new Map<HostId, number>();

  constructor(private readonly deps: HostCallRuntimeDeps) {
    this.now = deps.now ?? Date.now;
    this.clock = deps.clock ?? (() => ({ wall: this.now(), mono: performance.now() }));
    this.newId = deps.newId ?? randomUUID;
    this.settingsRequests = new HostSettingsRequests({
      client: () => deps.settingsClient?.() ?? null,
      hostName: (hostId) => deps.hosts().find((host) => host.hostId === hostId)?.name ?? null,
      controlOn: (hostId) => this.controlOn(hostId),
      ...(deps.askSettingsApproval ? { askApproval: deps.askSettingsApproval } : {}),
      // Handed over only by its own tick (#16752), never by "Never ask".
      skipsApproval: (helpSessionId) => {
        try {
          return deps.confirmationsSkipped?.(helpSessionId, HOST_SETTINGS_TOOL) === true;
        } catch (error) {
          logger.warn("Couldn't read the assistant's confirmations preference", { error });
          return false;
        }
      },
      prepareDelegation: (helpSessionId) =>
        this.prepareDelegation(helpSessionId, HOST_SETTINGS_TOOL),
      now: () => this.now(),
      newId: () => this.newId(),
    });
    this.hostWatches = new HostWatches({
      hosts: () => deps.hosts(),
      controlOn: (hostId) => this.controlOn(hostId),
      stillRunning: (run) => this.stillRunning(run),
      ...(deps.watchHosts ? { observe: deps.watchHosts } : {}),
      ...(deps.watchAgents
        ? {
            observeAgents: deps.watchAgents,
            readAgents: (hostId: HostId, options: { projectId?: string }) =>
              this.watchAgentsRead(hostId, options),
          }
        : {}),
      ...(deps.pluginNotifications ? { pluginNotifications: deps.pluginNotifications } : {}),
      // A global session standing by is never handed work its coordinator should get (#18143).
      mayTakeWork: (run) => this.caller(run.sessionId)?.standby !== true,
      ...(deps.local ? { localName: () => deps.local!.name() } : {}),
      ...(deps.localProjectHasAssistant
        ? { localProjectHasAssistant: deps.localProjectHasAssistant }
        : {}),
      ...(deps.queueNotice ? { queueNotice: deps.queueNotice } : {}),
      now: () => this.now(),
      clock: () => this.clock(),
      newId: () => this.newId(),
    });
  }

  /** The run a calling session answers in, or the fixed words on what it lacks. */
  private callerOrRefusal(helpSessionId: string): { run: OpenRun } | { refusal: string } {
    if (this.disposed) return { refusal: HOST_CONTROL_UNAVAILABLE_MESSAGE };
    const found = this.deps.callerRun(helpSessionId);
    if (found === null) return { refusal: NOT_ELIGIBLE_MESSAGE };
    return typeof found === "string" ? { refusal: CALLER_REFUSAL_MESSAGES[found] } : { run: found };
  }

  /** The run a calling session answers in, when it may reach hosts at all. */
  private caller(helpSessionId: string): OpenRun | null {
    const found = this.callerOrRefusal(helpSessionId);
    return "run" in found ? found.run : null;
  }

  /**
   * Why this session can't call the host tools right now, in fixed words;
   * null when it can (#18164). The same check every call makes, asked before
   * its arguments are read, so a caller that can't call learns that first.
   */
  callerRefusal(helpSessionId: string): string | null {
    const found = this.callerOrRefusal(helpSessionId);
    return "refusal" in found ? found.refusal : null;
  }

  /**
   * Whether this session is offered the host tools (#13493): any live
   * assistant session working through one of this machine's own views, from
   * its start and whether or not a host exists yet, since a client that reads
   * its tool list once never learns of a host added later. One a remote
   * Shell's view runs here is never offered them: a host relaying through
   * this machine could reach every other. The calls still ask of the running run.
   */
  isCallReachable(helpSessionId: string): boolean {
    return (
      !this.disposed &&
      this.deps.getSessionLane(helpSessionId) !== null &&
      this.deps.inLocalView?.(helpSessionId) === true
    );
  }

  /** Whether one of this Shell's assistants has a call out to `hostId` right now. */
  hasCallInFlight(hostId: HostId): boolean {
    return (this.callsOut.get(hostId) ?? 0) > 0;
  }

  /**
   * Whether a throwaway run one of this Shell's assistants launched may still
   * be going on `hostId` (#15878). The host ends a Shell's runs once its link
   * says goodbye, so the link stays until each run is seen over, its session
   * ends, or its time limit passes. Holding the link never keeps the host awake.
   */
  holdsThrowawayRuns(hostId: HostId): boolean {
    for (const session of this.throwawaySessions.values()) {
      if (session.holds(hostId)) return true;
    }
    return false;
  }

  /**
   * Whether agents one of this Shell's assistants launched on `hostId` may
   * still be running there (#16492), so its link stays up and every window
   * here shows the host's own counts of them with nobody opening it. Each is
   * held until full lists of the host's agents stop naming it, or the notice
   * window passes; asking reads that list now and then, only over a link
   * already up. Holding the link never keeps the host awake.
   */
  holdsLaunchedAgents(hostId: HostId): boolean {
    if (this.disposed || !this.launchedAgents.holds(hostId)) return false;
    const host = this.deps.hosts().find((candidate) => candidate.hostId === hostId);
    if (!host) {
      this.launchedAgents.forgetHost(hostId);
      this.launchedAgentReads.get(hostId)?.end?.();
      this.launchedAgentReads.delete(hostId);
      return false;
    }
    if (host.connection.status === "connected") this.readLaunchedAgents(hostId);
    return true;
  }

  /** Whether a call's launches are followed: a host's own, never this machine's. */
  private tracksLaunch(hostId: HostId, tool: string): boolean {
    return (
      hostId !== LOCAL_HOST_ID && this.deps.listAgentTargets !== undefined && launchesAgents(tool)
    );
  }

  /**
   * Asks a host which agents it lists, at most once an interval and one read
   * at a time. Only a full list lets an agent go: a failed, late or partial
   * one keeps every hold as it was.
   */
  private readLaunchedAgents(hostId: HostId): void {
    const list = this.deps.listAgentTargets;
    if (!list) return;
    const at = this.clock().mono;
    const last = this.launchedAgentReads.get(hostId);
    if (last !== undefined && (last.end !== null || at - last.at < LAUNCHED_AGENTS_READ_MS)) return;
    const read: { at: number; end: (() => void) | null } = { at, end: null };
    this.launchedAgentReads.set(hostId, read);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ended early by dispose or the host's removal, so no timer outlives either.
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), LAUNCHED_AGENTS_READ_TIMEOUT_MS);
      read.end = () => resolve(null);
    });
    void Promise.race([Promise.resolve().then(() => list(hostId)), late])
      .then(
        (listed) => {
          if (this.disposed || listed === null || !listed.complete) return;
          if (this.launchedAgentReads.get(hostId) !== read) return;
          const terminalIds = new Set(listed.targets.map((target) => target.terminalId));
          this.launchedAgents.listed(hostId, terminalIds, at);
        },
        (error: unknown) => {
          logger.debug("Couldn't list a host's agents", { hostId, error });
        }
      )
      .finally(() => {
        clearTimeout(timer);
        read.end = null;
      });
  }

  /**
   * Whether a host's dispatch into this Shell's view of its project is one
   * of this Shell's own assistants' calls to that host, running with that
   * assistant's Daintree confirmations skipped here (#15698). True only for
   * the call still out from the run that made it, in that view's project,
   * about exactly that call's action and arguments, while the person's
   * control switch for the host is on. The skip is this Shell's own
   * preference, read now: nothing the host sends turns it on. The host is
   * the connection's, never the payload's.
   */
  skipsRelayedDispatch(hostId: HostId, dispatch: RelayedDispatch): boolean {
    const call = this.relayedDispatchCall(hostId, dispatch);
    if (call === undefined || !this.skipsConfirmations(call, dispatch.actionId)) return false;
    this.grantSkip(call);
    return true;
  }

  /**
   * Whether a host's dispatch, matched to one of this Shell's own calls as
   * {@link skipsRelayedDispatch} matches it, is a preset move its view may
   * run unasked if that view finds it the pane's next own fallback step
   * (#17917). The call's one ask goes to that view, which either runs the
   * move or asks itself. Answers with what to call once the view says it ran
   * the move, bound to this call's own record so a resend that replaces it
   * under the id can't take the note; null when nothing is offered.
   */
  offersNextFallback(hostId: HostId, dispatch: RelayedDispatch): (() => void) | null {
    if (dispatch.actionId !== ASSISTANT_PRESET_MOVE_DELEGATE) return null;
    const call = this.relayedDispatchCall(hostId, dispatch);
    if (call === undefined) return null;
    let offered: boolean;
    try {
      offered = this.deps.checksNextFallback?.(call.helpSessionId, call.tool) === true;
    } catch (error) {
      logger.warn("Couldn't read the assistant's confirmations preference", { error });
      return null;
    }
    if (!offered) return null;
    call.asked = true;
    return () => {
      if (!call.skipped) this.grantSkip(call);
      // A resend of this very call to the same host, recorded afresh after
      // another send replaced this record under the id, joined the same run.
      const current = this.callsInFlight.get(dispatch.callId);
      if (
        current !== undefined &&
        current !== call &&
        current.hostId === call.hostId &&
        current.helpSessionId === call.helpSessionId &&
        sameCall(current, call) &&
        !current.skipped
      ) {
        this.grantSkip(current);
      }
    };
  }

  /**
   * Whether a host's dispatch into this Shell's view names one of this
   * Shell's own calls to that host that its caller cancelled (#17985): the
   * view runs nothing more of it, asked or not. The host is the connection's.
   */
  cancelledRelayedCall(hostId: HostId, call: { callId: string; helpSessionId: string }): boolean {
    const out = this.callsInFlight.get(call.callId);
    if (
      out?.cancelled === true &&
      out.hostId === hostId &&
      out.helpSessionId === call.helpSessionId
    ) {
      return true;
    }
    // Kept past the call's answer: a dispatch the host sent before it stopped may still come.
    return this.cancelledCalls.has(`${hostId}\u0000${call.helpSessionId}\u0000${call.callId}`);
  }

  /** The call a host's dispatch runs, while it may still be answered without asking. */
  private relayedDispatchCall(hostId: HostId, dispatch: RelayedDispatch): CallInFlight | undefined {
    const call = this.callsInFlight.get(dispatch.callId);
    if (
      this.disposed ||
      call === undefined ||
      call.asked ||
      call.cancelled ||
      call.hostId !== hostId ||
      call.helpSessionId !== dispatch.helpSessionId ||
      call.projectId !== dispatch.projectId ||
      !runsAsCall(call, dispatch.actionId, dispatch.args) ||
      !this.stillRunning(call.run) ||
      !this.controlOn(hostId)
    ) {
      return undefined;
    }
    return call;
  }

  /**
   * "Don't ask again for this kind of action" on the dialog a host's dispatch
   * into this Shell's view raises (#16752), for one of this Shell's own
   * assistants' calls, matched exactly as {@link skipsRelayedDispatch}
   * matches it and settled on the tool the assistant called. Its commit
   * writes only while that call is still out from the run that made it and
   * the person's control switch for the host is still on. Null otherwise.
   */
  relayedDelegation(
    hostId: HostId,
    dispatch: {
      callId: string;
      helpSessionId: string;
      projectId: string;
      actionId: string;
      args: unknown;
    }
  ): PreparedAssistantDelegation | null {
    const call = this.callsInFlight.get(dispatch.callId);
    if (
      this.disposed ||
      call === undefined ||
      call.hostId !== hostId ||
      call.helpSessionId !== dispatch.helpSessionId ||
      call.projectId !== dispatch.projectId ||
      HOST_ALWAYS_ASKS_ACTION_IDS.has(dispatch.actionId) ||
      !runsAsCall(call, dispatch.actionId, dispatch.args) ||
      !this.stillRunning(call.run) ||
      !this.controlOn(hostId)
    ) {
      return null;
    }
    return this.callDelegation(call, dispatch.callId);
  }

  /**
   * The hand-over a dialog about `call` may offer, whose commit holds only
   * while the call is still the one out under `callId`, from a run still
   * running, with the host's control switch on.
   */
  private callDelegation(
    call: CallInFlight,
    callId: string,
    calledActionId: string = call.tool
  ): PreparedAssistantDelegation | null {
    const prepared = this.prepareDelegation(call.helpSessionId, calledActionId);
    if (prepared === null) return null;
    return {
      offer: prepared.offer,
      approved: () => prepared.approved(),
      commit: () =>
        this.callsInFlight.get(callId) === call &&
        !call.cancelled &&
        this.stillRunning(call.run) &&
        this.controlOn(call.hostId) &&
        prepared.commit(),
    };
  }

  /** The hand-over a dialog may offer, or null when it can't be read or offered. */
  private prepareDelegation(
    helpSessionId: string,
    calledActionId: string
  ): PreparedAssistantDelegation | null {
    try {
      return this.deps.prepareDelegation?.(helpSessionId, calledActionId) ?? null;
    } catch (error) {
      logger.warn("Couldn't read the assistant's confirmations preference", { error });
      return null;
    }
  }

  /** Spends a call's one ask on the skip, and tells every send of it still out. */
  private grantSkip(call: CallInFlight): void {
    call.asked = true;
    call.skipped = true;
    for (const note of call.skipNotes) note();
  }

  /**
   * Whether the assistant that made a call runs it with Daintree's
   * confirmations skipped, for an action that may skip at all: one that would
   * move this window always asks. Settled on the tool the assistant called,
   * never the action the host dispatched for it (#16752): an owned delete
   * reaches here as `worktree.delete`, and handing over the owned one mustn't
   * hand over that. Callers have already matched the dispatch to the call. A
   * failed read keeps the dialog.
   */
  private skipsConfirmations(
    call: CallInFlight,
    actionId: string,
    calledActionId: string = call.tool
  ): boolean {
    if (HOST_ALWAYS_ASKS_ACTION_IDS.has(actionId)) return false;
    try {
      return this.deps.confirmationsSkipped?.(call.helpSessionId, calledActionId) === true;
    } catch (error) {
      logger.warn("Couldn't read the assistant's confirmations preference", { error });
      return false;
    }
  }

  /**
   * Whether a call to `hostId` from an assistant still running here may yet
   * send a notice (#13500). The host can't dial this Shell, so its link stays
   * open for as long as the call's notices are taken, unless the host said it
   * has nothing more for it (#13930).
   */
  awaitsNotices(hostId: HostId): boolean {
    return this.followedPins(hostId).length > 0;
  }

  /** The calls to `hostId` whose notices this Shell still waits for, to ask the host after. */
  noticeCalls(hostId: HostId): RelayNoticeStatusPayload["calls"] {
    return this.followedPins(hostId)
      .filter(([callId]) => !this.callsInFlight.has(callId))
      .map(([callId, pin]) => ({ helpSessionId: pin.run.sessionId, callId }));
  }

  private followedPins(hostId: HostId): Array<[string, NoticePin]> {
    const from = this.now() - NOTICE_PIN_TTL_MS;
    return [...this.noticePins].filter(
      ([, pin]) => pin.hostId === hostId && pin.armedAt >= from && this.stillRunning(pin.run)
    );
  }

  private pinOf(callId: string): NoticePin | undefined {
    return this.noticePins.get(callId) ?? this.settledPins.get(callId);
  }

  /** Its watch is over: its notices are still taken for a while, but it holds nothing open. */
  private settlePin(callId: string, pin: NoticePin): void {
    this.noticePins.delete(callId);
    remember(this.settledPins, callId, pin, MAX_SETTLED_PINS);
  }

  /**
   * Whether another call's notices can be followed. When the watches are
   * full, the ones over in all but name are settled first: past their time,
   * from a run no longer running, or answered with nothing more to follow
   * for any terminal (a call on this machine is never told settled by a
   * host). A batch naming a terminal twice may owe it a second notice.
   */
  private roomForPin(): boolean {
    if (this.noticePins.size < MAX_NOTICE_PINS) return true;
    const from = this.now() - NOTICE_PIN_TTL_MS;
    for (const [callId, pin] of [...this.noticePins]) {
      const done =
        pin.answered === true &&
        !this.callsInFlight.has(callId) &&
        pin.terminalIds.length > 0 &&
        new Set(pin.terminalIds).size === pin.terminalIds.length &&
        pin.terminalIds.every((terminalId) => pin.noticed.has(terminalId));
      if (done || pin.armedAt < from || !this.stillRunning(pin.run)) this.settlePin(callId, pin);
    }
    return this.noticePins.size < MAX_NOTICE_PINS;
  }

  /**
   * What a host said of the calls this Shell waits for notices from (#13930).
   * `settled`: it has nothing more for the call, so the link need not stay
   * open for it. `unknown` for a call it answered: it no longer holds what the
   * call asked for, as after a restart, so nothing will come; the run that
   * made it is told once, naming the terminals, while it is the one running.
   * The host is the connection's, never the payload's.
   */
  receiveNoticeStatus(hostId: HostId, answer: RelayNoticeStatusAnswer): void {
    const queue = this.deps.queueNotice;
    if (this.disposed) return;
    const lost = new Map<string, { run: OpenRun; terminalIds: Set<string> }>();
    for (const { helpSessionId, callId, status } of answer.calls) {
      const pin = this.noticePins.get(callId);
      if (pin === undefined || pin.hostId !== hostId || pin.run.sessionId !== helpSessionId) {
        continue;
      }
      // A resend out now may change what the host holds: the next ask hears it.
      if (status === "watching" || this.callsInFlight.has(callId)) continue;
      // One the host never answered may never have reached it: nothing was lost.
      // Nor was a notice that already came, with nothing to follow it. With
      // no terminals known, what came can't say nothing else was asked for.
      const missing = pin.terminalIds.filter((terminalId) => !pin.noticed.has(terminalId));
      if (
        status !== "unknown" ||
        pin.answered !== true ||
        (pin.terminalIds.length > 0 && missing.length === 0)
      ) {
        this.settlePin(callId, pin);
        continue;
      }
      this.noticePins.delete(callId);
      if (!this.stillRunning(pin.run)) continue;
      const key = `${pin.run.sessionId}\u0000${pin.run.terminalId}\u0000${pin.run.launchGeneration}`;
      const entry = lost.get(key) ?? { run: pin.run, terminalIds: new Set<string>() };
      for (const terminalId of missing) entry.terminalIds.add(terminalId);
      lost.set(key, entry);
    }
    if (queue === undefined || lost.size === 0) return;
    const hostName = this.hostName(hostId);
    for (const { run, terminalIds } of lost.values()) {
      const check = (): LaneWakeCheck => {
        if (!this.stillRunning(run)) return { kind: "unavailable", reason: "relaunched" };
        return this.controlOn(hostId)
          ? { kind: "ready" }
          : { kind: "unavailable", reason: "control-off" };
      };
      if (check().kind !== "ready") continue;
      queue(
        { helpSessionId: run.sessionId, terminalId: run.terminalId, projectId: run.projectId },
        {
          id: this.newId(),
          kind: "lost",
          lostNotices: { hostName, terminalIds: [...terminalIds] },
          recheck: check,
          beforeType: () => true,
          report: () => {},
        }
      );
    }
  }

  /**
   * A host asking the person here about one of this Shell's relayed calls it
   * would run itself, with no view of its own to ask in (#13501). Answered
   * only for a call still out to that host from the run that made it, about
   * exactly that call's action and arguments, once per call, and only while
   * the person's control switch for the host is on; asked in that
   * assistant's own window, unless that assistant runs with Daintree's
   * confirmations skipped here (#15698), when nobody is asked and the answer
   * says so. Anything else is `refused`, which approves nothing. The host is
   * the connection's, never the payload's.
   */
  async receiveApproval(
    hostId: HostId,
    payload: RelayApprovePayload | RelayApproveTimedPayload
  ): Promise<RelayApproveAnswer> {
    // Before anything awaits: the host's wait started when it asked.
    const receivedAt = this.now();
    const answer = (decision: RelayApproveAnswer["decision"]): RelayApproveAnswer => ({
      approvalId: payload.approvalId,
      argsHash: payload.argsHash,
      decision,
    });
    const call = this.callsInFlight.get(payload.callId);
    const ask = this.deps.askApproval;
    if (
      this.disposed ||
      ask === undefined ||
      call === undefined ||
      call.asked ||
      call.cancelled ||
      call.hostId !== hostId ||
      call.helpSessionId !== payload.helpSessionId ||
      call.projectId !== payload.projectId ||
      !asksAboutCall(call, payload) ||
      !this.stillRunning(call.run) ||
      !this.controlOn(hostId)
    ) {
      return answer("refused");
    }
    call.asked = true;
    // A close of finished agents is one kind of action however it was called
    // (#16750), so a batch answers to the same tick as one close. One the host saw
    // stopped on an error is the person's alone: no skip and no tick reach
    // it, and its dialog offers none.
    const personOnly = payload.closeClass === "requires-person";
    const calledActionId =
      payload.closeClass !== undefined ? ASSISTANT_GLOBAL_CLOSE_CONFIRMATION : call.tool;
    // The person's own "Never ask" covers their assistant's call on a host as
    // it does one here (#15698): nobody is asked, and the host is told so.
    if (!personOnly && this.skipsConfirmations(call, payload.actionId, calledActionId)) {
      this.grantSkip(call);
      return answer("skip-preference");
    }
    // Settled on the tool the assistant called (#16752), never the action
    // the host asks about: an owned delete is asked about as `worktree.delete`.
    const delegation = personOnly
      ? null
      : this.callDelegation(call, payload.callId, calledActionId);
    let reply: WindowApprovalAnswer | null;
    try {
      reply = await ask({
        hostId,
        helpSessionId: payload.helpSessionId,
        actionId: payload.actionId,
        args: payload.args,
        ...(payload.subject !== undefined ? { subject: payload.subject } : {}),
        lines: payload.lines,
        ...("holdBudgetMs" in payload
          ? { holdUntil: remoteHoldUntil(receivedAt, payload.holdBudgetMs) }
          : {}),
        ...(delegation !== null ? { delegation: delegation.offer } : {}),
      });
    } catch (error) {
      logger.warn("Asking about a host's call failed", { error });
      reply = null;
    }
    const decision = reply?.decision ?? null;
    // The call can end, or its run be replaced, while the person decides.
    if (
      decision === "approved" &&
      (this.callsInFlight.get(payload.callId) !== call ||
        call.cancelled ||
        !this.stillRunning(call.run) ||
        !this.controlOn(hostId))
    ) {
      return answer("refused");
    }
    // The host is told only the decision; the tick is this Shell's own.
    if (decision === "approved" && reply?.delegate === true && delegation !== null) {
      delegation.approved();
      delegation.commit();
    }
    return answer(decision ?? "refused");
  }

  /**
   * What a host saw of terminals this Shell's assistants asked it about
   * (#13500). The host is the connection's, never the payload's, and each
   * notice goes only to the run whose call armed it, while that run is the
   * one running: a run that replaced it never hears it.
   */
  receiveNotices(hostId: HostId, payload: RelayNoticesPayload): null {
    const queue = this.deps.queueNotice;
    if (this.disposed || queue === undefined) return null;
    const hostName = this.hostName(hostId);
    const receivedAt = this.now();
    for (const notice of payload.notices) {
      const seenKey = `${hostId}\u0000${notice.noticeId}`;
      if (this.seenNotices.has(seenKey)) continue;
      const pin = this.pinOf(notice.callId);
      if (
        pin === undefined ||
        pin.hostId !== hostId ||
        pin.run.sessionId !== notice.helpSessionId ||
        receivedAt - pin.armedAt > NOTICE_PIN_TTL_MS
      ) {
        continue;
      }
      // It came, whether or not it is still worth typing.
      if (notice.awaitingHandback !== true) pin.noticed.add(notice.terminalId);
      const check = this.checkNotice(pin, notice, receivedAt);
      if (check.kind !== "ready") continue;
      remember(this.seenNotices, seenKey, true, MAX_SEEN_NOTICES);
      const fired: FiredNotice = {
        terminalId: notice.terminalId,
        observation: notice.observation,
        ...(pin.note !== undefined ? { note: pin.note } : {}),
        ...(notice.awaitingHandback === true ? { awaitingHandback: true } : {}),
        ...(notice.lastTransitionAt !== undefined
          ? { lastTransitionAt: notice.lastTransitionAt }
          : {}),
      };
      queue(
        {
          helpSessionId: pin.run.sessionId,
          terminalId: pin.run.terminalId,
          projectId: pin.run.projectId,
        },
        {
          id: notice.noticeId,
          kind: "notice",
          hostNotice: { hostName, notice: fired },
          recheck: () => this.checkNotice(pin, notice, receivedAt),
          beforeType: () => true,
          report: () => {},
        }
      );
    }
    return null;
  }

  /** Whether a received notice may still be typed: its run, the switch, and no newer prompt. */
  private checkNotice(
    pin: NoticePin,
    notice: Pick<RelayNotice, "terminalId" | "callId">,
    receivedAt: number
  ): LaneWakeCheck {
    if (!this.stillRunning(pin.run)) return { kind: "unavailable", reason: "relaunched" };
    if (!this.controlOn(pin.hostId)) {
      return { kind: "unavailable", reason: "control-off" };
    }
    // Typed after a later prompt to the same terminal, it would read as that
    // one's answer; it waits while that prompt's call is unanswered. A notice
    // for the prompt itself is never stale by it.
    let pending = false;
    for (const mark of this.prompted.get(`${pin.hostId}\u0000${notice.terminalId}`) ?? []) {
      if (mark.callId === notice.callId || mark.at <= receivedAt) continue;
      if (mark.ran) return { kind: "unavailable", reason: "superseded" };
      pending = true;
    }
    return pending ? { kind: "held", reason: "prompt-pending" } : { kind: "ready" };
  }

  /**
   * Whether this Shell's assistants may reach a host now: this machine's own
   * projects whenever they are reachable at all (#14024), any other host only
   * while the person's control switch for it is on.
   */
  private controlOn(hostId: HostId): boolean {
    if (hostId === LOCAL_HOST_ID) return this.deps.local !== undefined;
    return this.deps.controlEnabled?.(hostId) === true;
  }

  private hostName(hostId: HostId): string {
    if (hostId === LOCAL_HOST_ID && this.deps.local) return this.deps.local.name();
    return this.deps.hosts().find((host) => host.hostId === hostId)?.name ?? "remote host";
  }

  private stillRunning(run: OpenRun): boolean {
    const now = this.caller(run.sessionId);
    return (
      now !== null &&
      now.projectId === run.projectId &&
      now.terminalId === run.terminalId &&
      now.launchGeneration === run.launchGeneration
    );
  }

  /**
   * A first send, noted before it goes out so a notice it arms can't arrive
   * ahead of its pin. A resend notes nothing: its first send was pinned to the
   * run that made it, and a run that replaced that one must not take it over.
   * A call the host is known not to have run is taken back: it armed
   * nothing, and its prompt made nothing stale.
   */
  private noteCall(
    callId: string,
    hostId: HostId,
    run: OpenRun,
    tool: string,
    args: Record<string, unknown>
  ): NotedCall {
    const marks: PromptMark[] = [];
    const keys: string[] = [];
    for (const terminalId of new Set(promptTargets(tool, args))) {
      const key = `${hostId}\u0000${terminalId}`;
      const mark: PromptMark = { at: this.now(), callId, sessionId: run.sessionId, ran: false };
      remember(
        this.prompted,
        key,
        trimMarks([...(this.prompted.get(key) ?? []), mark]),
        MAX_PROMPTED_TERMINALS
      );
      marks.push(mark);
      keys.push(key);
    }
    const pinned = relayCallArmsNotice(tool, args);
    let pin: NoticePin | undefined;
    if (pinned) {
      const note =
        tool === TERMINAL_NOTIFY_WHEN_IDLE_TOOL && typeof args.note === "string"
          ? sanitizeNotifyNote(args.note)
          : undefined;
      pin = {
        hostId,
        run: { ...run },
        armedAt: this.now(),
        ...(note !== undefined ? { note } : {}),
        terminalIds: noticeTargets(tool, args),
        noticed: new Set(),
      };
      this.noticePins.set(callId, pin);
    }
    const launch = this.tracksLaunch(hostId, tool);
    if (launch) this.launchedAgents.launching(hostId, run.sessionId, callId);
    let settled = false;
    return {
      ran: (result) => {
        if (settled) return;
        settled = true;
        for (const mark of marks) mark.ran = true;
        if (pin !== undefined && result !== undefined) noteAnswered(pin, result);
      },
      notRun: () => {
        if (settled) return;
        settled = true;
        if (launch) this.launchedAgents.launchFailed(hostId, callId);
        if (pin !== undefined) {
          if (this.noticePins.get(callId) === pin) this.noticePins.delete(callId);
          if (this.settledPins.get(callId) === pin) this.settledPins.delete(callId);
        }
        for (const key of keys) {
          const left = (this.prompted.get(key) ?? []).filter((mark) => mark.callId !== callId);
          if (left.length > 0) this.prompted.set(key, left);
          else this.prompted.delete(key);
        }
      },
    };
  }

  /** Who a call id already names here, from what is still held of it. */
  private knownCall(callId: string): { hostId: HostId; helpSessionId: string } | null {
    const out = this.callsInFlight.get(callId);
    if (out !== undefined) return { hostId: out.hostId, helpSessionId: out.helpSessionId };
    const pin = this.pinOf(callId);
    if (pin !== undefined) return { hostId: pin.hostId, helpSessionId: pin.run.sessionId };
    const launch = this.launchedAgents.launchOf(callId);
    if (launch !== null) return launch;
    for (const [key, marks] of this.prompted) {
      const mark = marks.find((candidate) => candidate.callId === callId);
      if (mark !== undefined) {
        return { hostId: key.slice(0, key.indexOf("\u0000")), helpSessionId: mark.sessionId };
      }
    }
    return null;
  }

  /**
   * One of this machine's help sessions ended: each host it launched a
   * throwaway run on closes them now, not at their time limits. A host this
   * can't reach still ends them on its own, when this Shell's link goes or the
   * limits pass.
   */
  endHelpSession(helpSessionId: string): void {
    this.hostWatches.endSession(helpSessionId);
    this.standDowns.delete(helpSessionId);
    const session = this.throwawaySessions.get(helpSessionId);
    this.throwawaySessions.delete(helpSessionId);
    const held = this.sessionEndHosts.get(helpSessionId);
    this.sessionEndHosts.delete(helpSessionId);
    const client = this.deps.client();
    if ((session === undefined && held === undefined) || !client?.throwawayRelease) return;
    // The release says the session ended; a host drops its held messages and plugin grants on it too.
    for (const hostId of new Set([...(session?.hosts ?? []), ...(held ?? [])])) {
      void client.throwawayRelease(hostId, { helpSessionId }).catch((error: unknown) => {
        logger.debug("Couldn't release a host's throwaway runs", { hostId, error });
      });
    }
  }

  /**
   * Coordination left this global session (#18143): its acting calls still in
   * flight are cancelled, as its own cancel would, so none that hasn't gone
   * out is sent, and a host stops what it can of one that has. What one
   * already did stays done, and a launch that lands late is the work's.
   */
  standDown(helpSessionId: string): void {
    const controller = this.standDowns.get(helpSessionId);
    this.standDowns.delete(helpSessionId);
    controller?.abort();
    // Nor is it handed plugins' notifications its coordinator should get (#18154).
    this.hostWatches.standDown(helpSessionId);
  }

  private withStandDown(helpSessionId: string, signal: AbortSignal | undefined): AbortSignal {
    let controller = this.standDowns.get(helpSessionId);
    if (controller === undefined) {
      controller = new AbortController();
      this.standDowns.set(helpSessionId, controller);
    }
    return signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
  }

  /**
   * A help session relaunched onto a new PTY: the same assistant, which keeps
   * what it made, but its earlier run's watches don't pass to the new one.
   */
  retireWatches(helpSessionId: string): void {
    this.hostWatches.endSession(helpSessionId);
  }

  /** What the agent watches `run` armed say of this machine's terminal's wait (#18279). */
  watchCoversWait(
    run: OpenRun,
    terminalId: string,
    since: number,
    hostId: HostId = LOCAL_HOST_ID
  ): "told" | "pending" | null {
    return this.hostWatches.coversWait(run, hostId, terminalId, since);
  }

  /** Forgets every call and notice; calls on hosts are left as they are. */
  dispose(): void {
    this.disposed = true;
    for (const end of [...this.sampleWaits]) end();
    this.hostWatches.dispose();
    this.throwawaySessions.clear();
    this.launchedAgents.clear();
    for (const read of this.launchedAgentReads.values()) read.end?.();
    this.launchedAgentReads.clear();
    this.sessionEndHosts.clear();
    this.standDowns.clear();
    this.callsOut.clear();
    this.callsInFlight.clear();
    this.noticePins.clear();
    this.settledPins.clear();
    this.seenNotices.clear();
    this.prompted.clear();
    this.callTimes.clear();
    this.cancelledCalls.clear();
    this.lastAgents.clear();
    this.agentsEpochs.clear();
    this.settingsRequests.dispose();
  }

  /**
   * Runs one of a host's own Daintree tools for the calling assistant
   * (#13493). The host admits it through its own MCP gates as this Shell's
   * sender and the caller's help session, at the caller's tier, so it can do
   * no more there than the assistant could here, and less where the host says
   * so. Needs only the person's "assistant control" switch for the host, not
   * messaging. A first send mints its callId, or takes the caller's own
   * `newCallId` (#14240) so a call whose whole answer was lost can still be
   * resent; a callId given back is always a resend, which the host never runs
   * twice and never starts if it holds no record of it.
   *
   * This machine's own id reaches its other projects (#14024), in process
   * and through those same gates, needing no switch: it is the person's own
   * machine. The caller's own project is refused, since its tools reach it
   * already and a second identity there would own what the first can't.
   */
  call(
    helpSessionId: string,
    args: HostCallArgs,
    context: HostCallContext
  ): Promise<HostControlOutcome<HostCallResult>> {
    return this.settle(helpSessionId, async (caller) => {
      // Before anything is noted, pinned or sent, resends and throwaways included.
      if (caller.standby === true && !globalStandbyMayRelay(args.tool)) {
        return {
          ...this.outcomeWith("policy_rejected", notCoordinatingDetail(caller.slot)),
          callId: args.callId ?? null,
          result: null,
        };
      }
      const projectId = args.projectId;
      if (args.throwaway === true || projectId === undefined) {
        return this.callThrowaway(helpSessionId, caller, args, context);
      }
      const callId = args.callId ?? args.newCallId ?? this.newId();
      // The caller's own id for a first send (#14240) may already name a call
      // here: another session's or host's is never taken over, and one of its
      // own is only ever resent, since the host may have forgotten it by now.
      const known = args.newCallId !== undefined ? this.knownCall(callId) : null;
      if (
        known !== null &&
        (known.hostId !== args.hostId || known.helpSessionId !== helpSessionId)
      ) {
        return {
          ...this.outcomeWith("conflict", CALL_ID_TAKEN_DETAIL),
          callId: null,
          result: null,
        };
      }
      const resend = args.callId !== undefined || known !== null;
      const sent = { callId, result: null };
      // A first send refused here sent nothing, so there is no call to follow.
      const unsent = { callId: resend ? callId : null, result: null };
      const local = args.hostId === LOCAL_HOST_ID ? this.deps.local : undefined;
      const host = local
        ? undefined
        : this.deps.hosts().find((candidate) => candidate.hostId === args.hostId);
      if (local) {
        if (projectId === caller.projectId) {
          return { ...this.outcomeWith("policy_rejected", CALL_OWN_PROJECT_DETAIL), ...unsent };
        }
      } else if (!host) {
        return { ...this.outcomeWith("not_found", CALL_NO_HOST_DETAIL), ...unsent };
      } else if (this.deps.controlEnabled?.(args.hostId) !== true) {
        return { ...this.outcomeWith("opted_out", CONTROL_OFF_DETAIL), ...unsent };
      }
      // The global assistant acts only on what it launched or was handed
      // (#14161), on any host: anything not allowed is refused. It also
      // reaches the plugin actions that opted into `assistantReach`: on this
      // machine as live as the project's own gate reads them (#18153), and on
      // another one as that host's registry says, which only it can (#18255).
      // It also reaches the project's plugin agent tools through their own two
      // operations, which the relay on the project's machine answers: this
      // one's (#18254), or a host's under its own consent and Agent tools
      // answer (#18256). Their names fit a plugin action's shape, so no host
      // receives them as one.
      const pluginAction =
        isGlobalAssistantId(caller.projectId) &&
        !globalAssistantMayRelay(args.tool) &&
        !isGlobalPluginToolOperation(args.tool) &&
        (local ? isPluginAssistantReachAction(args.tool) : mayNameHostPluginAction(args.tool));
      if (
        isGlobalAssistantId(caller.projectId) &&
        !globalAssistantMayRelay(args.tool) &&
        !pluginAction &&
        !isGlobalPluginToolOperation(args.tool)
      ) {
        return { ...this.outcomeWith("policy_rejected", CALL_GLOBAL_WITHHELD_DETAIL), ...unsent };
      }
      // A global session's acting call also stops when coordination leaves it (#18143).
      const signal =
        isGlobalAssistantId(caller.projectId) && !globalStandbyMayRelay(args.tool)
          ? this.withStandDown(helpSessionId, context.signal)
          : context.signal;
      const toolArgs = args.args ?? {};
      if (Buffer.byteLength(JSON.stringify(toolArgs), "utf8") > MAX_RELAY_ARGS_BYTES) {
        return { ...this.outcomeWith("too_large", CALL_TOO_LARGE_DETAIL), ...unsent };
      }
      // Cancelled before it went out (#17985): nothing is sent or kept. A first
      // send never ran; a resend learns nothing of the call it resends.
      if (signal?.aborted) {
        return resend
          ? { ...this.outcomeWith("ambiguous", CALL_RESEND_CANCELLED_DETAIL), ...sent }
          : { ...this.ok(), ...unsent, result: CALL_CANCELLED_BEFORE_RESULT };
      }
      // Decided in the same turn as the pin is taken, so calls at once can't overfill it.
      if (!resend && relayCallArmsNotice(args.tool, toolArgs) && !this.roomForPin()) {
        return {
          ...this.outcomeWith("rate_limited", CALL_NOTICES_FULL_DETAIL, NOTICE_ROOM_RETRY_MS),
          ...unsent,
        };
      }
      const runMs = relayRunMs(args.tool, toolArgs);
      // The same call sent again (a resend, or a retry under its own `newCallId`)
      // dates from its first send.
      const callKey = `${args.hostId}\u0000${helpSessionId}\u0000${callId}`;
      const askedAt = this.callTimes.get(callKey) ?? this.now();
      if (!this.callTimes.has(callKey)) remember(this.callTimes, callKey, askedAt, MAX_CALL_TIMES);
      const payload: RelayCallRequest = {
        helpSessionId,
        projectId,
        tier: context.tier,
        callId,
        resend,
        tool: args.tool,
        args: toolArgs,
        runMs,
        // From the runtime's own lane, so no argument the model passes can set or clear it.
        ...(isGlobalAssistantId(caller.projectId) ? { global: true as const } : {}),
        // Admitted only as a plugin action, so the host runs it only as one.
        ...(pluginAction ? { pluginAction: true as const } : {}),
        ...(caller.conversationOwnershipId !== undefined
          ? { conversationId: caller.conversationOwnershipId }
          : {}),
      };
      const noted = resend
        ? NOTHING_NOTED
        : this.noteCall(callId, args.hostId, caller, args.tool, toolArgs);
      // This machine's own projects hear the session end in process. A host
      // is noted before the send, so an answer lost on the way still leaves it told.
      if (
        !local &&
        ((args.tool === "terminal.sendCommandOwned" && holdsWhenBusy(toolArgs.whenBusy)) ||
          isGlobalPluginToolOperation(args.tool))
      ) {
        let hosts = this.sessionEndHosts.get(helpSessionId);
        if (hosts === undefined) {
          hosts = new Set();
          this.sessionEndHosts.set(helpSessionId, hosts);
        }
        hosts.add(args.hostId);
      }
      const record = {
        hostId: args.hostId,
        helpSessionId,
        projectId,
        tool: args.tool,
        args: toolArgs,
        tier: context.tier,
        run: caller,
      };
      const sendDone = this.trackSend(callId, record, context.noteSkipPreference);
      // A cancel stops the call this help session holds under the callId on its
      // host (#17985). Once it goes, nothing asked about that call is approved,
      // and nothing of it a host dispatches here later runs.
      const inFlight = this.callsInFlight.get(callId);
      const cancel: RelayCallCancel | undefined =
        signal !== undefined
          ? {
              signal,
              onCancel: () => {
                if (inFlight !== undefined) inFlight.cancelled = true;
                remember(this.cancelledCalls, callKey, true, MAX_CANCELLED_CALLS);
              },
            }
          : undefined;
      let answer: McpCallAnswer;
      // The host answered, but didn't take the cancel: kept for what it ran, said as unknown.
      let cancelUnconfirmed = false;
      try {
        answer = local
          ? await this.relayLocal(local, payload, cancel)
          : await this.requireClient().relayCall(
              args.hostId,
              payload,
              runMs + RELAY_ANSWER_GRACE_MS,
              cancel
            );
      } catch (error) {
        // A first send that never went out ran nothing: no later dispatch under the id is its.
        if (!resend && codeOf(error) === "CANCELLED") this.cancelledCalls.delete(callKey);
        if (!(error instanceof RelayCancelUnconfirmedError) || error.answer === undefined) {
          return this.sendFailure(error, host, callId, resend, noted);
        }
        answer = error.answer;
        cancelUnconfirmed = true;
      } finally {
        sendDone();
      }
      switch (answer.status) {
        // A tool error may still have run some of a batch before it failed.
        case "done": {
          noted.ran(answer.result);
          // A resend's too: it may be the answer its first send lost. One with
          // nothing readable (a tool that threw or ran out of time after it
          // was dispatched) may still have launched, so it stays held as lost.
          if (this.tracksLaunch(args.hostId, args.tool) && answer.result.structured !== null) {
            this.launchedAgents.launched(
              args.hostId,
              callId,
              launchedTerminalIds(answer.result.structured)
            );
          }
          try {
            this.deps.noteAnswered?.({
              helpSessionId,
              hostId: args.hostId,
              hostName: local ? null : (host?.name ?? null),
              projectId,
              tool: args.tool,
              args: toolArgs,
              structured: answer.result.structured,
              askedAt,
            });
          } catch (error) {
            logger.debug("Couldn't note an answered call", { callId, error });
          }
          // A resend that got the answer its first send lost: the host has the call.
          const pin = resend ? this.pinOf(callId) : undefined;
          if (pin?.hostId === args.hostId && pin.run.sessionId === helpSessionId) {
            noteAnswered(pin, answer.result);
          }
          // It ran on past its cancel: what it did is kept above, and a resend reads it.
          if (cancelUnconfirmed) {
            return { ...this.outcomeWith("ambiguous", CALL_CANCEL_UNCONFIRMED_DETAIL), ...sent };
          }
          return { ...this.ok(), callId, result: answer.result };
        }
        case "unknown":
          noted.ran();
          return { ...this.outcomeWith("expired", CALL_UNKNOWN_DETAIL), ...sent };
        case "conflict":
          noted.ran();
          return { ...this.outcomeWith("conflict", CALL_CONFLICT_DETAIL), ...sent };
        // What the host saw of its Shell's cancel (#17985), never a claim the tool did nothing.
        case "cancelled":
          if (answer.dispatch === "before") {
            noted.notRun();
            return { ...this.ok(), ...sent, result: CALL_CANCELLED_BEFORE_RESULT };
          }
          noted.ran();
          return { ...this.outcomeWith("ambiguous", CALL_CANCELLED_AFTER_DETAIL), ...sent };
        case "refused": {
          noted.notRun();
          const { code, detail } =
            (local ? LOCAL_REFUSAL_DETAILS[answer.reason] : undefined) ??
            RELAY_REFUSAL_DETAILS[answer.reason];
          return { ...this.outcomeWith(code, detail), ...sent };
        }
      }
    });
  }

  /**
   * One of this machine's own relayed calls (#14024), stopped in process when
   * its cancel aborts (#17985), as a host stops one on MCP_CANCEL.
   */
  private async relayLocal(
    local: LocalHostReach,
    payload: RelayCallRequest,
    cancel: RelayCallCancel | undefined
  ): Promise<McpCallAnswer> {
    const signal = cancel?.signal;
    const sent: { taken: boolean | null } = { taken: null };
    const onAbort = () => {
      cancel?.onCancel?.();
      sent.taken = local.cancelCall?.(payload.helpSessionId, payload.callId) ?? false;
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let answer: McpCallAnswer;
    try {
      answer = await local.relayCall(payload);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (sent.taken === false) throw new RelayCancelUnconfirmedError(answer);
    return answer;
  }

  /**
   * Counts one send out to its host until `done`: a resend while its first
   * send is still out is the same call and shares that record, so an approval
   * the host is asking for still counts.
   */
  private trackSend(
    callId: string,
    record: Omit<CallInFlight, "asked" | "sends" | "skipped" | "skipNotes" | "cancelled">,
    noteSkip?: () => void
  ): () => void {
    const { hostId, helpSessionId } = record;
    this.callsOut.set(hostId, (this.callsOut.get(hostId) ?? 0) + 1);
    const sharing = this.callsInFlight.get(callId);
    const inFlight: CallInFlight =
      sharing !== undefined && sharing.hostId === hostId && sharing.helpSessionId === helpSessionId
        ? sharing
        : {
            ...record,
            asked: false,
            sends: 0,
            skipped: false,
            skipNotes: new Set(),
            cancelled: false,
          };
    inFlight.sends += 1;
    if (inFlight !== sharing) this.callsInFlight.set(callId, inFlight);
    // Each send's own, so a send that settled, having written its record, is
    // told nothing; and only a send of the same call, since the host refuses a
    // different one under that callId as a conflict, which ran nothing.
    const note =
      noteSkip !== undefined && (inFlight === sharing ? sameCall(inFlight, record) : true)
        ? () => noteSkip()
        : undefined;
    if (note !== undefined) {
      if (inFlight.skipped) note();
      else inFlight.skipNotes.add(note);
    }
    return () => {
      if (note !== undefined) inFlight.skipNotes.delete(note);
      const left = (this.callsOut.get(hostId) ?? 1) - 1;
      if (left > 0) this.callsOut.set(hostId, left);
      else this.callsOut.delete(hostId);
      inFlight.sends -= 1;
      if (inFlight.sends === 0 && this.callsInFlight.get(callId) === inFlight) {
        this.callsInFlight.delete(callId);
      }
    };
  }

  /** What a send that threw settles as: never sent, refused by the link, or maybe run. */
  private sendFailure(
    error: unknown,
    host: ObservedHost | undefined,
    callId: string,
    resend: boolean,
    noted: NotedCall
  ): HostCallResult {
    const sent = { callId, result: null };
    const unsent = { callId: resend ? callId : null, result: null };
    switch (codeOf(error)) {
      case "OUTCOME_UNKNOWN":
        noted.ran();
        return { ...this.outcomeWith("ambiguous", CALL_AMBIGUOUS_DETAIL), ...sent };
      // Cancelled before it went out (#17985): a resend learns nothing of its call.
      case "CANCELLED":
        noted.notRun();
        return resend
          ? { ...this.outcomeWith("ambiguous", CALL_RESEND_CANCELLED_DETAIL), ...sent }
          : { ...this.ok(), ...unsent, result: CALL_CANCELLED_BEFORE_RESULT };
      case "CANCEL_UNCONFIRMED":
        noted.ran();
        return { ...this.outcomeWith("ambiguous", CALL_CANCEL_UNCONFIRMED_DETAIL), ...sent };
      // Never written to the link: a first send is simply not sent.
      case "HOST_DISCONNECTED":
        noted.notRun();
        return resend
          ? { ...this.outcomeWith("disconnected", CALL_RESEND_DISCONNECTED_DETAIL), ...sent }
          : { ...this.outcomeWith("disconnected", CALL_NOT_SENT_DETAIL), ...unsent };
      case "RATE_LIMITED":
        noted.notRun();
        return {
          ...this.outcomeWith("rate_limited", CALL_RATE_LIMITED_DETAIL, 1_000),
          ...unsent,
        };
      case "PLUGIN_ACTION_UNSUPPORTED":
        noted.notRun();
        return {
          ...this.outcomeWith("unsupported", pluginActionUnsupportedDetail(host!)),
          ...unsent,
        };
      // Only a link answers it, so only for a host this Shell knows.
      case "UNSUPPORTED":
        noted.notRun();
        return { ...this.outcomeWith("unsupported", unsupportedCallDetail(host!)), ...unsent };
      case "PERMISSION":
        noted.notRun();
        return {
          ...this.outcomeWith("policy_rejected", CALL_SENDER_REFUSED_DETAIL),
          ...unsent,
        };
      default:
        // No client to send it with: nothing went out.
        if (error instanceof RefusalError) {
          noted.notRun();
          throw error;
        }
        // Sent, then something unreadable came back: it may have run.
        noted.ran();
        logger.warn("A relayed call ended without a known outcome", { error });
        return { ...this.outcomeWith("ambiguous", CALL_AMBIGUOUS_DETAIL), ...sent };
    }
  }

  /**
   * A throwaway call (#14446): a short-lived agent of this session's own on a
   * host, or on this machine, with no project. It goes to the host's own
   * runs, never to a view or a project's MCP session, so a window that is
   * stuck, switching or holding a lease there changes nothing. The same
   * switches, callIds and outcomes as a project call; a resend never runs
   * twice, so a launch never launches twice.
   */
  private async callThrowaway(
    helpSessionId: string,
    caller: OpenRun,
    args: HostCallArgs,
    context: { tier: "core" | "full" }
  ): Promise<HostCallResult> {
    const parsed = HostThrowawayCallSchema.safeParse({ tool: args.tool, args: args.args ?? {} });
    if (!parsed.success) {
      return {
        ...this.outcomeWith("policy_rejected", THROWAWAY_TOOLS_DETAIL),
        callId: null,
        result: null,
      };
    }
    const callId = args.callId ?? args.newCallId ?? this.newId();
    const known = args.newCallId !== undefined ? this.knownCall(callId) : null;
    if (known !== null && (known.hostId !== args.hostId || known.helpSessionId !== helpSessionId)) {
      return { ...this.outcomeWith("conflict", CALL_ID_TAKEN_DETAIL), callId: null, result: null };
    }
    const resend = args.callId !== undefined || known !== null;
    const sent = { callId, result: null };
    const unsent = { callId: resend ? callId : null, result: null };
    const local = args.hostId === LOCAL_HOST_ID ? this.deps.local : undefined;
    const host = local
      ? undefined
      : this.deps.hosts().find((candidate) => candidate.hostId === args.hostId);
    if (!local) {
      if (!host) return { ...this.outcomeWith("not_found", CALL_NO_HOST_DETAIL), ...unsent };
      if (this.deps.controlEnabled?.(args.hostId) !== true) {
        return { ...this.outcomeWith("opted_out", CONTROL_OFF_DETAIL), ...unsent };
      }
    }
    const runMs = relayRunMs(args.tool, parsed.data.args, THROWAWAY_MIN_RUN_MS);
    const payload: ThrowawayCallPayload = {
      helpSessionId,
      tier: context.tier,
      callId,
      resend,
      call: parsed.data,
      runMs,
    };
    const sendDone = this.trackSend(callId, {
      hostId: args.hostId,
      helpSessionId,
      projectId: null,
      tool: args.tool,
      args: parsed.data.args,
      tier: context.tier,
      run: caller,
    });
    // Taken now: an answer that lands after the session ended changes a record nothing keeps.
    const session = local ? null : this.throwawaySession(helpSessionId);
    let holdsLaunch = false;
    let answer: ThrowawayCallAnswer;
    try {
      if (local) {
        answer = local.throwawayCall
          ? await local.throwawayCall(payload)
          : { status: "refused", reason: "throwaway-off" };
      } else {
        // Before it is sent: a launch whose answer is lost may still have launched,
        // and its run may last its whole limit from when the host got to it.
        if (parsed.data.tool === THROWAWAY_LAUNCH_TOOL) {
          const limitMs = parsed.data.args.timeLimitMs ?? DEFAULT_THROWAWAY_TIME_LIMIT_MS;
          holdsLaunch = session!.launching(
            args.hostId,
            callId,
            limitMs + runMs + RELAY_ANSWER_GRACE_MS
          );
        }
        answer = await this.requireClient().throwawayCall(
          args.hostId,
          payload,
          runMs + RELAY_ANSWER_GRACE_MS
        );
      }
    } catch (error) {
      const noted: NotedCall = holdsLaunch
        ? { ran: () => {}, notRun: () => session!.launchFailed(callId) }
        : NOTHING_NOTED;
      return this.sendFailure(error, host, callId, resend, noted);
    } finally {
      sendDone();
    }
    if (session)
      noteThrowawayAnswer(session, args.hostId, parsed.data, callId, answer, holdsLaunch);
    switch (answer.status) {
      case "done":
        return {
          ...this.ok(),
          callId,
          result: { isError: false, structured: answer.result, text: null },
        };
      case "failed":
        return {
          ...this.ok(),
          callId,
          result: {
            isError: true,
            structured: { code: answer.reason, message: THROWAWAY_FAILURE_MESSAGES[answer.reason] },
            text: null,
          },
        };
      case "unknown":
        return { ...this.outcomeWith("expired", CALL_UNKNOWN_DETAIL), ...sent };
      case "conflict":
        return { ...this.outcomeWith("conflict", CALL_CONFLICT_DETAIL), ...sent };
      case "refused": {
        const { code, detail } =
          answer.reason === "control-off"
            ? RELAY_REFUSAL_DETAILS["control-off"]
            : THROWAWAY_REFUSAL_DETAILS[answer.reason];
        return { ...this.outcomeWith(code, detail), ...sent };
      }
    }
  }

  private throwawaySession(helpSessionId: string): ThrowawaySession {
    let session = this.throwawaySessions.get(helpSessionId);
    if (session === undefined) {
      session = new ThrowawaySession(() => this.clock().mono);
      this.throwawaySessions.set(helpSessionId, session);
    }
    return session;
  }

  /**
   * Makes sure the calling assistant's own project is on a host (#14140),
   * with nobody clicking: found there, or cloned there by the host, with the
   * branch's worktree when asked. Needs the person's control switch for the
   * host here, and the host's own consent there. Questions for the person
   * come back in the answer; nothing is pushed, sent or opened.
   */
  ensureProject(
    helpSessionId: string,
    args: HostEnsureProjectArgs
  ): Promise<HostControlOutcome<HostEnsureProjectResult>> {
    return this.settle(helpSessionId, async (caller) => {
      const none = { hostId: args.hostId, answer: null };
      if (args.hostId === LOCAL_HOST_ID) {
        return { ...this.outcomeWith("policy_rejected", ENSURE_LOCAL_DETAIL), ...none };
      }
      const host = this.deps.hosts().find((candidate) => candidate.hostId === args.hostId);
      if (!host) return { ...this.outcomeWith("not_found", CALL_NO_HOST_DETAIL), ...none };
      if (this.deps.controlEnabled?.(args.hostId) !== true) {
        return { ...this.outcomeWith("opted_out", CONTROL_OFF_DETAIL), ...none };
      }
      const ensure = this.deps.ensureProject;
      if (!ensure)
        return { ...this.outcomeWith("unsupported", ENSURE_UNAVAILABLE_DETAIL), ...none };
      try {
        const answer = await ensure({
          toHostId: args.hostId,
          projectId: caller.projectId,
          worktreePath: args.worktreePath ?? null,
          worktree: args.worktree === true,
          copy: args.copy ?? null,
          accept: args.accept ?? [],
        });
        return { ...this.ok(), hostId: args.hostId, answer };
      } catch (error) {
        switch (codeOf(error)) {
          case "UNSUPPORTED":
            return { ...this.outcomeWith("unsupported", unsupportedCallDetail(host)), ...none };
          case "PERMISSION":
            return { ...this.outcomeWith("policy_rejected", ENSURE_HOST_REFUSED_DETAIL), ...none };
          case "HOST_DISCONNECTED":
          case "HOST_VERSION_MISMATCH":
          case "HOST_MODE_OFF":
          case "HOST_SSH_ACCESS_DENIED":
          case "HOST_CONNECTION_UNUSABLE":
            return { ...this.outcomeWith("disconnected", ENSURE_DISCONNECTED_DETAIL), ...none };
          case "VALIDATION":
          case "NOT_FOUND":
            logger.warn("A step of bringing a project to a host was refused", {
              code: codeOf(error),
            });
            return { ...this.outcomeWith("conflict", ENSURE_REFUSED_DETAIL), ...none };
          default:
            // Its code only: an error's message can name a folder on either machine.
            logger.warn("Bringing a project to a host ended without a known outcome", {
              code: codeOf(error),
            });
            return { ...this.outcomeWith("ambiguous", ENSURE_AMBIGUOUS_DETAIL), ...none };
        }
      }
    });
  }

  /**
   * Reads, previews and applies a host's named settings for the calling
   * assistant (#14167), under the person's control switch for each host. A
   * change is applied only once the person approves the exact preview, asked
   * in this assistant's own window, and only while this run is still the one
   * running.
   */
  settings(
    helpSessionId: string,
    args: HostSettingsArgs,
    context?: HostSettingsContext
  ): Promise<HostControlOutcome<HostSettingsResult>> {
    return this.settle(helpSessionId, (caller) =>
      this.settingsRequests.run(
        helpSessionId,
        () => this.stillRunning(caller),
        args,
        context?.noteSkipPreference
      )
    );
  }

  /**
   * Arms, cancels or lists the calling run's own host watches (#14463), agent
   * watches (#16188) and plugin-notification watches too, and reads a plugin
   * notification given to it (#18154).
   */
  watch(helpSessionId: string, args: HostWatchArgs): Promise<HostControlOutcome<HostWatchResult>> {
    return this.settle(helpSessionId, async (caller) => {
      if (args.operation === "read")
        return this.hostWatches.read(caller, args.notificationId ?? "");
      if (args.operation === "arm" && args.agentsWaiting === true) {
        return this.hostWatches.armAgents(caller, args);
      }
      if (args.operation === "arm" && args.pluginNotifications === true) {
        return this.hostWatches.armPlugins(caller, args);
      }
      return this.hostWatches.run(caller, args);
    });
  }

  /**
   * One host's agents for an agent watch's arm to name those already waiting
   * (#16188): the read `host.list` makes with `includeAgents`, but only over a
   * link already up, never touched, dialled or given a new credential, and
   * only what was read now, never one kept from before.
   */
  private async watchAgentsRead(
    hostId: HostId,
    options: { projectId?: string }
  ): Promise<AgentWatchRead> {
    if (hostId === LOCAL_HOST_ID) {
      const local = this.deps.local;
      if (!local) return { status: "unread" };
      // This machine's own transitions are always heard; the read only names who waits now.
      return {
        status: "read",
        directory: await this.localAgents(local, options),
        waitingEvents: true,
      };
    }
    if (!this.controlOn(hostId)) return { status: "unread" };
    const host = this.deps.hosts().find((candidate) => candidate.hostId === hostId);
    if (!host || host.connection.status !== "connected") return { status: "link-down" };
    const client = this.deps.client();
    const read = client?.agentsOnOpenLink;
    if (!client || !read) return { status: "unread" };
    const payload = options.projectId === undefined ? {} : { projectId: options.projectId };
    const answer = await withinMs(
      Promise.resolve()
        .then(() => read.call(client, hostId, payload, PROJECTS_READ_MS))
        .catch((error: unknown) => (codeOf(error) === "UNSUPPORTED" ? "unsupported" : null)),
      PROJECTS_READ_MS,
      null
    );
    if (answer === null) return { status: "unread" };
    if (answer === "unsupported") return { status: "unsupported" };
    if (answer.status === "refused") return { status: "refused" };
    return {
      status: "read",
      directory: agentDirectoryAs(hostId, fitAgentDirectory(capEntries(answer.directory))),
      waitingEvents: answer.waitingEvents === true,
      ...(answer.heldForLane !== undefined && answer.heldForLane.length > 0
        ? { heldForLane: answer.heldForLane }
        : {}),
    };
  }

  bringBack(
    helpSessionId: string,
    args: HostBringBackArgs
  ): Promise<HostControlOutcome<HostBringBackResult>> {
    return this.settle(helpSessionId, async () =>
      runHostBringBack(
        {
          hostIds: () => this.deps.hosts().map((host) => host.hostId),
          controlOn: (hostId) => this.deps.controlEnabled?.(hostId) === true,
          ...(this.deps.bringBack ? { bringBack: this.deps.bringBack } : {}),
        },
        args
      )
    );
  }

  /**
   * Opens an agent CLI's own sign-in on a connected host in the window showing
   * the caller (#18197), for a CLI that host reports on the link open now.
   */
  startAgentSignIn(
    helpSessionId: string,
    args: HostStartAgentSignInArgs,
    signal?: AbortSignal
  ): Promise<HostControlOutcome<HostStartAgentSignInResult>> {
    return this.settle(helpSessionId, async (caller) => {
      if (caller.standby === true) {
        return this.outcomeWith("policy_rejected", notCoordinatingSignInDetail(caller.slot));
      }
      const start = this.deps.startAgentSignIn;
      // A global session's offer is withdrawn when coordination leaves it (#18143).
      const withdrawn = isGlobalAssistantId(caller.projectId)
        ? this.withStandDown(helpSessionId, signal)
        : signal;
      return runHostAgentSignIn(
        {
          host: (hostId) => {
            const host = this.deps.hosts().find((candidate) => candidate.hostId === hostId);
            if (!host) return null;
            const connected = host.connection.status === "connected";
            const name = host.name;
            // As Settings → Hosts lists them: only what the link open now brought.
            // None reported yet reads as unknown, as `host.list` reads it.
            const current =
              connected && host.summaryFromCurrentLink !== false ? host.summary : null;
            const clis = current?.agentClis ?? [];
            return {
              name,
              connected,
              agentIds: clis.length === 0 ? null : clis.map((cli) => cli.agentId),
            };
          },
          controlOn: (hostId) => this.deps.controlEnabled?.(hostId) === true,
          ...(start
            ? {
                offer: (
                  host: { hostId: HostId; name: string },
                  agentId: string,
                  abort?: AbortSignal
                ) =>
                  start({
                    helpSessionId,
                    hostId: host.hostId,
                    hostName: host.name,
                    agentId,
                    ...(abort ? { signal: abort } : {}),
                  }),
              }
            : {}),
        },
        args,
        withdrawn
      );
    });
  }

  /**
   * Hands the runs the global Assistant names to the person's Trash review in
   * Canopy (#18494). Its answer is the same whichever runs it names, listed
   * there or not, so it tells nothing a refused close didn't (#12980).
   */
  reviewTrash(
    helpSessionId: string,
    args: HostReviewTrashArgs
  ): Promise<HostControlOutcome<HostReviewTrashResult>> {
    return this.settle(helpSessionId, async (caller) => {
      if (!isGlobalAssistantId(caller.projectId)) {
        return this.outcomeWith("policy_rejected", REVIEW_TRASH_GLOBAL_ONLY_DETAIL);
      }
      if (caller.standby === true) {
        return this.outcomeWith("policy_rejected", notCoordinatingReviewDetail(caller.slot));
      }
      if (args.hostId !== LOCAL_HOST_ID) {
        return this.outcomeWith("unsupported", REVIEW_TRASH_LOCAL_ONLY_DETAIL);
      }
      const offer = this.deps.offerTrashReview;
      if (!offer) return this.outcomeWith("unsupported", REVIEW_TRASH_UNSUPPORTED_DETAIL);
      const answer = await offer(args.runs);
      if (answer === "canopy_off") {
        return this.outcomeWith("unsupported", REVIEW_TRASH_CANOPY_OFF_DETAIL);
      }
      if (answer === "no_window") {
        return this.outcomeWith("unsupported", REVIEW_TRASH_NO_WINDOW_DETAIL);
      }
      return { outcome: "ok", detail: REVIEW_TRASH_OK_DETAIL, retryAfterMs: null };
    });
  }

  /**
   * A connected host's SSH host public keys, read there over the link with the
   * trust that link rests on (#18258). A read: a standby assistant may make it too.
   */
  sshHostKeys(
    helpSessionId: string,
    args: HostSshHostKeysArgs,
    signal?: AbortSignal
  ): Promise<HostControlOutcome<HostSshHostKeysResult>> {
    return this.settle(helpSessionId, async () => {
      const reader = this.deps.sshHostKeys?.() ?? null;
      return runHostSshHostKeys(
        {
          hostIds: () => this.deps.hosts().map((host) => host.hostId),
          controlOn: (hostId) => this.deps.controlEnabled?.(hostId) === true,
          versionMismatch: (hostId) =>
            this.deps.hosts().find((host) => host.hostId === hostId)?.connection.status ===
            "version-mismatch",
          ...(reader
            ? { read: (hostId: HostId, abort?: AbortSignal) => reader.read(hostId, abort) }
            : {}),
        },
        args,
        signal
      );
    });
  }

  /**
   * `terminal.getStatus` in many projects on many hosts in one answer
   * (#16191): each host read at once, in one exchange where it can, each
   * project through the gates `host.call` meets there.
   */
  status(
    helpSessionId: string,
    args: HostStatusArgs,
    context: { tier: "core" | "full" }
  ): Promise<HostControlOutcome<HostStatusResult>> {
    return this.settle(helpSessionId, (caller) => {
      const global = isGlobalAssistantId(caller.projectId);
      return runHostStatus(
        {
          callerProjectId: caller.projectId,
          global,
          mayRelay: !global || globalAssistantMayRelay(STATUS_READ_TOOL),
          tier: context.tier,
          hostIds: () => this.deps.hosts().map((host) => host.hostId),
          controlOn: (hostId) => this.deps.controlEnabled?.(hostId) === true,
          ...(this.deps.local ? { local: this.deps.local } : {}),
          client: () => this.deps.client(),
          // Read as a call is: the link is held while it runs.
          holdHost: (hostId) => {
            this.callsOut.set(hostId, (this.callsOut.get(hostId) ?? 0) + 1);
            return () => {
              const left = (this.callsOut.get(hostId) ?? 1) - 1;
              if (left > 0) this.callsOut.set(hostId, left);
              else this.callsOut.delete(hostId);
            };
          },
          newId: this.newId,
          now: this.now,
        },
        helpSessionId,
        args
      );
    });
  }

  list(
    helpSessionId: string,
    args: HostListArgs = {}
  ): Promise<HostControlOutcome<HostListResult>> {
    const agentsOf = args.includeAgents === true ? { projectId: args.projectId } : null;
    return this.settle(helpSessionId, async (caller) => {
      const scope = projectScope(args);
      // Scoped to this machine, so asking for a reading never dials a host.
      if (args.sampleLocalLoad === true && scope.hostId !== LOCAL_HOST_ID) {
        throw new RefusalError("INVALID_ARGS", SAMPLE_SCOPE_MESSAGE);
      }
      const wanted = (hostId: string) => scope.hostId === null || scope.hostId === hostId;
      const local = wanted(LOCAL_HOST_ID) ? this.deps.local : undefined;
      // Each load is projected after every read below settles, against one clock
      // reading: a slow project read must not leave a sample looking fresher
      // than it is when the answer goes out.
      const sampled = new Map<HostListEntry, Sampled>();
      // Pages are cut to fit once every host has answered, so one host's long
      // names can't take the whole answer's room.
      const paged = new Map<HostListEntry, ProjectPage>();
      // A reading taken for this call: its load, never its CLIs, which it doesn't read.
      const probed = new Map<HostListEntry, LocalReading>();
      const here = local
        ? this.localEntry(local, caller, agentsOf, sampled, scope, paged, {
            wanted: args.sampleLocalLoad === true,
            into: probed,
          })
        : null;
      const observed = this.deps.hosts();
      this.forgetUnreadableHosts(observed);
      // Cached reads are pruned against every host, not only the one listed.
      const seenHosts = observed.filter((seen) => wanted(seen.hostId));
      const hosts = await Promise.all(
        seenHosts.map(async (seen): Promise<HostListEntry> => {
          const { host, dialed } = await this.dialed(seen);
          const connected = host.connection.status === "connected";
          const control = this.deps.controlEnabled?.(host.hostId) === true;
          const [page, agents, sample] = await Promise.all([
            connected && control ? this.hostProjects(host.hostId, scope) : null,
            agentsOf ? this.hostAgents(host, control, agentsOf) : null,
            dialed ? this.firstSample(host) : host,
          ]);
          const summary = sample.summary;
          // The history outlives a reconnect: what an earlier link brought is
          // not what the host says now, however recently it came.
          const earlier = connected && sample.summaryFromCurrentLink === false;
          const entry: HostListEntry = {
            hostId: host.hostId,
            name: host.name,
            connection: observedConnection(host.connection),
            link: projectHostLink(host.connection, host.disconnectedByPerson === true),
            build: projectHostBuild(host.connection, host.lastHandshake ?? null),
            agentClis: projectHostAgentClis(null, false, false),
            rttMs: host.connection.status === "connected" ? host.connection.rttMs : null,
            lastSeenAt: host.lastSeenAt,
            load: null,
            // A tally from before the link dropped is history, not what is running now.
            agentsObserved:
              connected && !earlier && summary?.agentsObserved
                ? { ...summary.agentsObserved }
                : null,
            projects: null,
            projectInventory: null,
            control,
            ...(agents ? { agents } : {}),
          };
          if (summary) {
            sampled.set(entry, { summary, receipt: sample.summaryReceipt ?? null, earlier });
          }
          if (page) paged.set(entry, page);
          return entry;
        })
      );
      const settled = here ? await here : null;
      const entries = settled ? [settled, ...hosts] : hosts;
      const now = this.clock();
      for (const entry of entries) {
        const held = sampled.get(entry);
        if (!held) continue;
        const live = entry.link.status === "connected" || entry.link.status === "local";
        const measured = sampleFreshness(held.summary, held.receipt, now);
        const freshness = held.earlier
          ? { ...measured, stale: true, staleReason: "earlier-link" as const }
          : measured;
        entry.load = projectHostLoad(held.summary, freshness);
        entry.agentClis = projectHostAgentClis(held.summary, live, !freshness.stale);
      }
      for (const [entry, reading] of probed) {
        const held = sampled.get(entry);
        // A reading that couldn't measure CPU doesn't displace a held sample that still has it fresh.
        if (
          typeof reading.summary.cpuPercent !== "number" &&
          held &&
          answersLoad(held.summary, held.receipt, now)
        ) {
          continue;
        }
        entry.load = projectHostLoad(
          reading.summary,
          sampleFreshness(reading.summary, reading.receipt, now)
        );
      }
      fitProjectPages([...paged.values()], projectBudget(entries, paged));
      for (const [entry, page] of paged) {
        entry.projects = page.projects;
        entry.projectInventory = inventoryOf(page);
      }
      return { hosts: agentsOf ? fitToResponse(entries) : entries };
    });
  }

  /**
   * The snapshot the global assistant starts with (#14547): every host as this
   * Shell observes it, this machine first, and the projects of each it can see
   * now. No caller, so it is no answer to one: it never dials a host, reads no
   * agents or load, and arms nothing. A host whose projects don't come back in
   * time is still named, with its projects unknown.
   */
  async inventory(): Promise<HostInventorySnapshot> {
    const toListed = (projects: readonly HostProjectSummary[]) =>
      projects.map((project) => ({
        projectId: project.id,
        name: project.name,
        frontendAttached: project.frontendAttached ?? null,
      }));
    const local = this.deps.local;
    const localHost = local
      ? withinMs(
          Promise.resolve()
            .then(() => local.projects())
            .catch(() => null),
          INVENTORY_READ_MS,
          null
        ).then((projects): HostInventoryHost => ({
          hostId: LOCAL_HOST_ID,
          name: local.name(),
          connection: "connected",
          local: true,
          control: true,
          projects: projects ? toListed(projects) : null,
          projectTotal: projects ? projects.length : null,
        }))
      : null;
    const read = this.deps.listHostProjects;
    const lists = new Map(
      await Promise.all(
        this.deps.hosts().map(async (seen) => {
          const readable =
            seen.connection.status === "connected" &&
            this.deps.controlEnabled?.(seen.hostId) === true &&
            read !== undefined;
          const projects = readable
            ? await withinMs(
                read(seen.hostId).catch(() => null),
                INVENTORY_READ_MS,
                null
              )
            : null;
          return [seen.hostId, projects] as const;
        })
      )
    );
    const here = localHost ? await localHost : null;
    // Observed again once every read is in: a host removed meanwhile is gone,
    // and one that dropped or was switched off meanwhile claims no projects.
    const remote = this.deps.hosts().map((host): HostInventoryHost => {
      const control = this.deps.controlEnabled?.(host.hostId) === true;
      const listed = host.connection.status === "connected" && control;
      const projects = listed ? (lists.get(host.hostId) ?? null) : null;
      return {
        hostId: host.hostId,
        name: host.name,
        connection: observedConnection(host.connection),
        local: false,
        control,
        projects: projects ? toListed(projects) : null,
        // A host sends at most this many and says nothing of the rest.
        projectTotal: projects && projects.length < MAX_LISTED_PROJECTS ? projects.length : null,
      };
    });
    const hosts = here ? [here, ...remote] : remote;
    return { takenAt: this.now(), hosts };
  }

  /**
   * This machine, first (#14024): the projects of its own a call under
   * `local` reaches, which are all but the caller's own, or null when they
   * couldn't be read in time. Nothing about it is sampled or tallied here; its
   * load is the sample already held, unless the caller asked for a reading
   * (#18475) and none held is fresh with a CPU figure.
   */
  private async localEntry(
    local: LocalHostReach,
    caller: OpenRun,
    agentsOf: { projectId?: string } | null,
    sampled: Map<HostListEntry, Sampled>,
    scope: ProjectScope,
    paged: Map<HostListEntry, ProjectPage>,
    reading: { wanted: boolean; into: Map<HostListEntry, LocalReading> }
  ): Promise<HostListEntry> {
    const summary = local.latestSummary?.() ?? null;
    const receipt = summary ? (local.summaryReceipt?.(summary) ?? null) : null;
    const sampleLoad = local.sampleLoad;
    // Judged ahead by how long the reads below may take, so a held sample this
    // answer would give out stale doesn't stand in for a reading.
    const needsReading = (marginMs: number) =>
      reading.wanted &&
      sampleLoad !== undefined &&
      !answersLoad(summary, receipt, aheadBy(this.clock(), marginMs));
    const takeReading = () =>
      Promise.resolve()
        .then(() => sampleLoad!.call(local))
        .catch(() => null);
    let probe = needsReading(HELD_LOAD_MARGIN_MS) ? takeReading() : null;
    const projects = await withinMs(
      Promise.resolve()
        .then(() => local.projects())
        .catch(() => null),
      PROJECTS_READ_MS,
      null
    );
    const entry: HostListEntry = {
      hostId: LOCAL_HOST_ID,
      name: local.name(),
      connection: "connected",
      link: projectHostLink({ status: "local" }, false),
      // No handshake: this machine's own build isn't one it was told.
      build: { source: "unknown", handshake: null },
      agentClis: projectHostAgentClis(null, true, false),
      rttMs: null,
      lastSeenAt: null,
      load: null,
      agentsObserved: null,
      projects: null,
      projectInventory: null,
      control: true,
      ...(agentsOf ? { agents: await this.localAgents(local, agentsOf) } : {}),
    };
    if (summary) sampled.set(entry, { summary, receipt });
    // The reads above can outlast the margin; the answer goes out as soon as they're done.
    probe ??= needsReading(0) ? takeReading() : null;
    const taken = probe ? await probe : null;
    if (taken) reading.into.set(entry, taken);
    if (projects !== null) {
      // The caller's own project is left out before paging, so its cursor's
      // revision is of the list this caller sees.
      const reachable = projects.filter((project) => project.id !== caller.projectId);
      paged.set(entry, pageProjects(reachable, scope.pageOptions(LOCAL_HOST_ID, false)));
    }
    return entry;
  }

  private async localAgents(
    local: LocalHostReach,
    options: { projectId?: string }
  ): Promise<AgentDirectory> {
    const read = local.agents;
    if (!read) return unreadAgentDirectory("unsupported");
    const directory = await withinMs(
      Promise.resolve()
        .then(() => read.call(local, options))
        .catch(() => null),
      PROJECTS_READ_MS,
      null
    );
    return directory === null ? unreadAgentDirectory("unreachable") : directory;
  }

  /**
   * A host's workers and assistants as the host itself reads them (#14455),
   * under both its control switch here and its own consent, addressed by this
   * Shell's id for it. A read that fails answers with the last one of the same
   * filter, marked stale and dated when it was seen; one that is refused, or
   * that control here no longer allows, answers with nothing and forgets it.
   */
  private async hostAgents(
    host: ObservedHost,
    control: boolean,
    options: { projectId?: string }
  ): Promise<AgentDirectory> {
    if (!control) {
      this.forgetAgents(host.hostId);
      return unreadAgentDirectory("unreachable");
    }
    const key = agentsKey(host.hostId, options.projectId);
    const client = this.deps.client();
    const read = client?.agents;
    if (!client || !read || host.connection.status !== "connected") return this.lastAgentsOf(key);
    const payload = options.projectId === undefined ? {} : { projectId: options.projectId };
    const epoch = this.agentsEpochs.get(host.hostId) ?? 0;
    // Known from the start, so removing the host while this read runs is a forget it sees.
    this.agentsEpochs.set(host.hostId, epoch);
    const answer = await withinMs(
      Promise.resolve()
        .then(() => read.call(client, host.hostId, payload, PROJECTS_READ_MS))
        .catch((error: unknown) => (codeOf(error) === "UNSUPPORTED" ? "unsupported" : null)),
      PROJECTS_READ_MS,
      null
    );
    // Control may have gone off while it was read: nothing read now or before is shown or kept.
    if (this.deps.controlEnabled?.(host.hostId) !== true) {
      this.forgetAgents(host.hostId);
      return unreadAgentDirectory("unreachable");
    }
    // Forgotten while it was read, as by control going off and on again: it isn't kept.
    const current = (this.agentsEpochs.get(host.hostId) ?? 0) === epoch;
    if (answer === null)
      return current ? this.lastAgentsOf(key) : unreadAgentDirectory("unreachable");
    if (answer === "unsupported" || answer.status === "refused") {
      this.forgetAgents(host.hostId);
      return unreadAgentDirectory(answer === "unsupported" ? "unsupported" : "unreachable");
    }
    const directory = agentDirectoryAs(
      host.hostId,
      fitAgentDirectory(capEntries(answer.directory))
    );
    if (directory.coverage === "unsupported") {
      this.forgetAgents(host.hostId);
      return directory;
    }
    // The host couldn't read itself and knew nothing: what was seen here before still holds.
    if (directory.coverage === "unreachable") {
      return current ? this.lastAgentsOf(key) : directory;
    }
    if (!current) return directory;
    this.lastAgents.delete(key);
    this.lastAgents.set(key, directory);
    if (this.lastAgents.size > LAST_AGENTS_MAX) {
      this.lastAgents.delete(this.lastAgents.keys().next().value as string);
    }
    return directory;
  }

  private lastAgentsOf(key: string): AgentDirectory {
    const previous = this.lastAgents.get(key);
    return previous
      ? { ...previous, coverage: "stale", complete: false }
      : unreadAgentDirectory("unreachable");
  }

  private forgetAgents(hostId: HostId): void {
    this.agentsEpochs.set(hostId, (this.agentsEpochs.get(hostId) ?? 0) + 1);
    const prefix = agentsKey(hostId, undefined);
    for (const key of [...this.lastAgents.keys()]) {
      if (key.startsWith(prefix)) this.lastAgents.delete(key);
    }
  }

  /**
   * A host the person removed, or whose control is off here, takes what was
   * read of it along, on any listing: turning control back on reads it afresh.
   */
  private forgetUnreadableHosts(observed: readonly ObservedHost[]): void {
    const readable = new Set(
      observed
        .filter((host) => this.deps.controlEnabled?.(host.hostId) === true)
        .map((host) => agentsKey(host.hostId, undefined))
    );
    const gone = [...this.agentsEpochs.keys()].filter(
      (hostId) => !observed.some((host) => host.hostId === hostId)
    );
    for (const hostId of [...observed.map((host) => host.hostId), ...gone]) {
      if (!readable.has(agentsKey(hostId, undefined))) this.forgetAgents(hostId);
    }
    for (const key of [...this.lastAgents.keys()]) {
      if (!readable.has(key.slice(0, key.indexOf("\u0000") + 1))) this.lastAgents.delete(key);
    }
  }

  /**
   * A host with control on that this Shell holds no link to, dialed first:
   * the Shell lets an unused link go after a few minutes, and `host.call`
   * dials it again on demand, so to the assistant it is a host it can reach,
   * not one that is down. One the person disconnected stays as it is. Observed
   * again afterwards, whatever came of it, and said whether it was dialed.
   */
  private async dialed(host: ObservedHost): Promise<{ host: ObservedHost; dialed: boolean }> {
    const connect = this.deps.connect;
    const status = host.connection.status;
    if (!connect || (status !== "disconnected" && status !== "connecting")) {
      return { host, dialed: false };
    }
    if (this.deps.controlEnabled?.(host.hostId) !== true) return { host, dialed: false };
    // A dial that throws before it is under way fails this host's entry, never the listing.
    const dial = Promise.resolve()
      .then(() => connect(host.hostId, LIST_CONNECT_MS))
      .catch(() => undefined);
    await withinMs(dial, LIST_CONNECT_MS, undefined);
    const observed = this.deps.hosts().find((candidate) => candidate.hostId === host.hostId);
    return { host: observed ?? host, dialed: true };
  }

  /**
   * A host just dialed whose summary an earlier link brought, observed again
   * once the new link's first one arrives (#15736): the host sends what it
   * holds as a link opens, but the dial is done before that lands. Waits at
   * most {@link FIRST_SAMPLE_MS}, and no longer once the host drops, goes or
   * has its control switched off; the observation returned is this one or a
   * later one whose summary came on the link open now.
   */
  private firstSample(host: ObservedHost): Promise<ObservedHost> {
    const watch = this.deps.watchHosts;
    if (
      !watch ||
      this.disposed ||
      host.connection.status !== "connected" ||
      host.summaryFromCurrentLink !== false
    ) {
      return Promise.resolve(host);
    }
    return new Promise((resolve) => {
      let off: (() => void) | null = null;
      let done = false;
      const finish = (observed: ObservedHost) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.sampleWaits.delete(end);
        off?.();
        resolve(observed);
      };
      const end = () => finish(host);
      const check = () => {
        const now = this.deps.hosts().find((candidate) => candidate.hostId === host.hostId);
        if (
          !now ||
          now.connection.status !== "connected" ||
          this.deps.controlEnabled?.(host.hostId) !== true
        ) {
          finish(host);
        } else if (now.summaryFromCurrentLink === true) {
          finish(now);
        }
      };
      const timer = setTimeout(end, FIRST_SAMPLE_MS);
      timer.unref?.();
      this.sampleWaits.add(end);
      try {
        off = watch({
          changed: check,
          summary: (hostId) => {
            if (hostId === host.hostId) check();
          },
        });
      } catch {
        finish(host);
        return;
      }
      // Told synchronously as it subscribed: finished before there was anything to let go.
      if (done) off();
      else check();
    });
  }

  /** A page of a connected host's projects, or null when it didn't say in time. */
  private async hostProjects(hostId: HostId, scope: ProjectScope): Promise<ProjectPage | null> {
    const read = this.deps.listHostProjects;
    if (!read) return null;
    const projects = await withinMs(
      read(hostId).catch(() => null),
      PROJECTS_READ_MS,
      null
    );
    if (projects === null) return null;
    // A host sends at most this many and says nothing of the rest.
    const capped = projects.length >= MAX_LISTED_PROJECTS;
    return pageProjects(projects, scope.pageOptions(hostId, capped));
  }

  private ok(): { outcome: "ok"; detail: null; retryAfterMs: null } {
    return { outcome: "ok", detail: null, retryAfterMs: null };
  }

  /** An outcome and the fixed words that say what it means here. */
  private outcomeWith(
    code: Exclude<HostControlOutcomeCode, "ok">,
    detail: string,
    retryAfterMs: number | null = null
  ): { outcome: HostControlOutcomeCode; detail: string | null; retryAfterMs: number | null } {
    return { outcome: code, detail, retryAfterMs };
  }

  private requireClient(): NonNullable<ReturnType<HostCallRuntimeDeps["client"]>> {
    const client = this.deps.client();
    if (!client) throw new RefusalError("UNAVAILABLE");
    return client;
  }

  private async settle<T>(
    helpSessionId: string,
    work: (caller: OpenRun) => Promise<T>
  ): Promise<HostControlOutcome<T>> {
    const caller = this.callerOrRefusal(helpSessionId);
    if ("refusal" in caller) return { ok: false, code: "NOT_ELIGIBLE", message: caller.refusal };
    try {
      return { ok: true, value: await work(caller.run) };
    } catch (error) {
      if (error instanceof RefusalError) {
        return { ok: false, code: error.code, message: error.message };
      }
      console.error("[HostCall] Unexpected failure:", error);
      return { ok: false, code: "UNAVAILABLE", message: ERROR_MESSAGE };
    }
  }
}

/** A host that can't run relayed calls, named with the version it said it runs. */
function pluginActionUnsupportedDetail(host: ObservedHost): string {
  return `${host.name} runs a Daintree that can't run its plugin actions for another machine's global Assistant, so it refused this send before running it. It needs a newer Daintree.`;
}

function unsupportedCallDetail(host: ObservedHost): string {
  const version = host.connection.status === "connected" ? host.connection.handshake.version : null;
  return version !== null
    ? `${host.name} runs Daintree ${version}, which can't run tools for other machines' assistants. It needs a newer Daintree.`
    : `${host.name} can't run tools for other machines' assistants. It may need a newer Daintree.`;
}
