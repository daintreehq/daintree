// eager-import-allow: reads help-session state via store.get synchronously
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import type { WindowRegistry } from "../window/WindowRegistry.js";
import { isRemoteEndpointHandle, NO_VIEW_HANDLE } from "../ipc/endpoint.js";
import {
  GLOBAL_ASSISTANT_READINESS_TOOL,
  isGlobalAssistantId,
} from "../../shared/config/globalAssistant.js";
import { store } from "../store.js";
import { getHelpFolderPath } from "./HelpService.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import { probeMcpServer, probeMcpSseServer } from "./mcp-server/readinessProbe.js";
import {
  getAssistantWiredAgentIds,
  getEffectiveAgentConfig,
  hasAssistantMcpImplementation,
} from "../../shared/config/agentRegistry.js";
import type { HelpAssistantTier } from "../../shared/types/ipc/maps.js";
import type { HelpAdoptResult } from "../../shared/types/ipc/help.js";
import type { HelpAssistantDaintreeConfirmations } from "../../shared/types/ipc/api.js";
import {
  ASKS_FOR_EVERYTHING,
  isHelpAssistantDaintreeConfirmations,
  resolveAssistantAgentSkip,
  resolveAssistantConfirmationPolicy,
} from "../../shared/utils/assistantDaintreeConfirmations.js";
import { sanitizeDelegatedConfirmations } from "../../shared/config/assistantConfirmationDelegation.js";
import {
  DEFAULT_HELP_ASSISTANT_TIER,
  normalizeHelpAssistantTier,
} from "../../shared/config/helpAssistantTierAllowlists.js";
import type { ActionContext } from "../../shared/types/actions.js";
import type { PtyClient } from "./PtyClient.js";
import type { McpServerService } from "./McpServerService.js";
import { ASSISTANT_SCRATCH_ENV_VAR } from "./AssistantScratchService.js";
import {
  ASSISTANT_RUN_CHECKPOINT_ENV_VAR,
  ASSISTANT_RUN_CHECKPOINT_WRITER_ENV_VAR,
  ASSISTANT_GLOBAL_CHECKPOINT_BUCKET,
  isSafeCheckpointSegment,
} from "./AssistantRunCheckpointService.js";
import { pluginMcpGrantRegistry } from "./pluginAgentMcp/grantRegistry.js";
import { RESERVED_PLUGIN_SERVER_KEYS } from "./pluginAgentMcp/serverKeys.js";
import { agentSupportsAssistantContent } from "./AssistantContentMirror.js";
import { resolveAssistantPluginKnowledge } from "./AssistantPluginKnowledge.js";
import { setScheduledRunOfSession } from "./scheduledRuns/assistantWorkerLaunches.js";
import type { HelpSessionProjectFacts } from "./helpSessionProjectMetadata.js";
import type {
  PendingHelpHibernation,
  PendingHelpHibernationStore,
} from "./PendingHelpHibernationStore.js";
import type {
  ConversationLaunchPreset,
  KeptConversationPreset,
} from "../../shared/types/assistantPreset.js";
import type { AgentPresetSource } from "../../shared/utils/agentPresets.js";
import { AssistantSessionFiles } from "./AssistantSessionFiles.js";
import { HelpSessionError } from "./helpSessionError.js";
import { publishHelpSessionService } from "./helpSessionRuntime.js";
import { events } from "./events.js";
import {
  ASSISTANT_AGENT_DIR_KEY_MAX_LENGTH,
  ASSISTANT_AGENT_DIR_KEY_PATTERN,
  ASSISTANT_SLOTS,
  assistantSessionDirName,
  assistantSlotKey,
  isAssistantSessionDirName,
  isValidAssistantSlot,
  projectIdFromSlotKey,
  slotFromSlotKey,
} from "../../shared/config/assistantSlots.js";

export {
  antigravityProjectReadRules,
  antigravityReadRules,
  codexTrustArgs,
  projectRuleRoots,
} from "./AssistantSessionFiles.js";
export { HelpSessionError, type HelpSessionErrorCode } from "./helpSessionError.js";

// Narrow type so the test suite (and any future caller) can satisfy this
// dependency without instantiating a full PtyClient. `kill` is the original
// displacement path (fire-and-forget); `gracefulKill` is used by the
// eviction-revoke path to capture the agent's resume session ID before
// killing — that's what powers the renderer's `[[hibernateSessions]]` resume
// the next time the user reopens the project.
type PtyKillClient = Pick<PtyClient, "kill" | "gracefulKill">;

// Injected rather than imported: the reader pulls in ProjectStore (sqlite) and
// the git service cache, which this eagerly-loaded service must not drag into
// startup — and which the test suite can then replace with a plain function.
export type ProjectMetadataReader = (
  projectId: string,
  projectPath: string
) => Promise<HelpSessionProjectFacts>;

const SESSIONS_DIR_NAME = "help-sessions";
const SESSION_TOKEN_BYTES = 32;
// SHA-256 → 16-char hex slice. Stable per absolute project path; collisions
// in 64 bits of project-path-derived entropy are not a real concern for a
// machine-local set of projects.
const PROJECT_HASH_LEN = 16;

// `core` is the default tool set for assistant sessions: orchestration —
// worktrees, agent launches, prompts, terminal reads and waits, moves and
// closes, and the issue and PR reads that pick and confirm the work — which is
// what the assistant is almost always asked to do, while
// every other tool stays out of the per-turn tool list until the user picks
// `full`. Admission and approval are separate gates: a `danger: "confirm"` tool
// admitted here still goes to the renderer for a native ConfirmDialog. What
// each set permits vs. withholds is locked by the policy guard in
// `mcp-server/__tests__/tierAuth.test.ts`; this constant selects the
// provisioning default.
const DEFAULT_TIER: HelpAssistantTier = DEFAULT_HELP_ASSISTANT_TIER;
const DEFAULT_DAINTREE_CONTROL = true;
const DEFAULT_DOC_SEARCH = true;
const DEFAULT_RUNBOOK_SEARCH = true;
const DEFAULT_BYPASS_PERMISSIONS = false;
/** Schedule-started sessions whose run is remembered past their end; the oldest go first. */
const SCHEDULED_RUN_SESSIONS_KEPT = 64;

function isValidStartedBy(startedBy: HelpSessionStartedBy): boolean {
  if (startedBy.kind === "update-restart" || startedBy.kind === "standing-restart") return true;
  const parts =
    startedBy.kind === "relay"
      ? [startedBy.senderId, startedBy.linkSessionId, startedBy.askingHelpSessionId]
      : startedBy.kind === "local"
        ? [startedBy.askingHelpSessionId]
        : startedBy.kind === "schedule"
          ? [startedBy.scheduleId, startedBy.runId]
          : [];
  return parts.length > 0 && parts.every((part) => typeof part === "string" && part.length > 0);
}

/** The global Assistant has no project; its checkpoints live in the reserved `global` bucket. */
function runCheckpointKeyFor(projectId: string): string {
  return isGlobalAssistantId(projectId) ? ASSISTANT_GLOBAL_CHECKPOINT_BUCKET : projectId;
}

// Belt-and-suspenders bound for orphaned provisional bearers (#10698). A
// session record is minted at provision time, then bound to a PTY terminal once
// the agent spawns. If the launch hangs past the renderer watchdog AND the
// watchdog's revoke somehow didn't run (renderer crash, view torn down
// mid-launch), the record can outlive the launch with a live token but no bound
// terminal. The periodic sweep revokes any such unbound record older than this
// ceiling. Bound sessions are never swept regardless of age — they're healthy
// long-lived assistants. 30 min mirrors the MCP idle-reaper horizon; an orphan
// is reaped between 30 and ~35 min old (this floor plus up to one sweep
// interval). The 90s launch watchdog is the primary fix — this is the
// renderer-crash backstop, so the coarse timing is intentional.
const ORPHAN_SESSION_MAX_AGE_MS = 30 * 60 * 1000;
const ORPHAN_SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
// Project metadata is informational, so a git call that hangs must not hold
// the assistant launch hostage — past this bound the block is written without
// the facts the reader would have supplied.
const PROJECT_METADATA_READ_TIMEOUT_MS = 5000;

interface ProvisionInput {
  projectId: string;
  projectPath: string;
  agentId: string;
  windowId: number;
  projectViewWebContentsId: number;
  /**
   * Which assistant lane this session occupies (#12108). Optional on the way
   * in so pre-slot callers and fixtures still mean slot 0, but an explicitly
   * supplied out-of-range slot is rejected by `validateProvisionInput` rather
   * than clamped — silently landing in a neighbouring lane would displace a
   * session the caller never named.
   */
  slot?: number;
  /**
   * Refuse with `LANE_OCCUPIED` rather than displace a session already in the
   * lane: set when nobody at this machine asked for it (a hub on another
   * machine starting an assistant), so it can never end someone's assistant.
   */
  vacantOnly?: boolean;
  /**
   * Whether the view asking still drives the project, read when its launch
   * stands in another's way (#14981): a launch whose view lost control can no
   * longer spawn, end itself, or let go of its claim, so main ends it then.
   */
  viewDrives?: () => boolean;
  /**
   * Refuse with `LANE_KEPT` a lane that keeps a stopped conversation, or one
   * claimed for a resume (#16763): a start never takes the person's
   * conversation over, so it can't replace the lane's pointer at its spawn.
   */
  refuseKept?: true;
  /**
   * The stopped conversation the caller is starting over: refuse with
   * `LANE_KEPT` if the lane's pointer now names another one, so a view that
   * last saw an older pause can't replace the conversation that followed it.
   */
  expectKept?: { agentId: string; agentSessionId: string };
  /**
   * The claim a main-side resume holds on the lane (`claimLaneResume`): the
   * one provision a lane being resumed admits, and only while the claim still
   * holds, so a discard meanwhile refuses it.
   */
  resumeClaimId?: string;
  /**
   * Snapshot of the renderer's `ActionContext` captured synchronously when
   * the user launched the assistant, before any `await`. Bound to the MCP
   * session at handshake and replayed as `contextOverride` on every tool
   * dispatch so a focus shift during the model's turn can't retarget the
   * action onto the wrong worktree/terminal (#8317). Optional — older
   * renderers / test fixtures omit it and fall back to live context.
   */
  actionContext?: ActionContext;
  /**
   * Who asked for an assistant started with no view (#13511, #13496). Only
   * with no view: `windowId` and `projectViewWebContentsId` are then both
   * `NO_VIEW_HANDLE`.
   */
  startedBy?: HelpSessionStartedBy;
  /**
   * The installation's one global assistant (#14159): provisioned with no view
   * and no one to ask, under `GLOBAL_ASSISTANT_ID`, and never a project lane.
   */
  global?: true;
  /** Reopen an earlier conversation in the global assistant's place (#18169). Only with `global`. */
  switchingTo?: LaneConversationSwitch;
}

/**
 * Which assistant started one with no view (#13511, #13496), taken at launch
 * from the caller's own session, never from anything it sent: one of this
 * machine's assistants by its help session, or another machine's by the
 * sender its link session proved, that link session, and the Shell's help
 * session that asked. Kept for the run's whole life, whichever views show it
 * later, and what decides who may close it.
 */
export type HelpSessionStartedBy =
  | { kind: "local"; askingHelpSessionId: string }
  | { kind: "relay"; senderId: string; linkSessionId: string; askingHelpSessionId: string }
  /** A due schedule whose agent is the Assistant (#16169), for one run of it. */
  | { kind: "schedule"; scheduleId: string; runId: string }
  /** A lane a restart to install an update stopped, resumed by the next launch (#16753). */
  | { kind: "update-restart" }
  /** A lane kept running across restarts, resumed by the next launch after a quit or crash (#18177). */
  | { kind: "standing-restart" };

/** A stopped lane's kept conversation, as its pointer holds it (#16763). */
export interface KeptLane {
  slot: number;
  agentId: string;
  /** Empty when the lane never learned its conversation's id. */
  agentSessionId: string;
  capturedAt: number;
  /** The lane's launch revision as it was read (#18358). */
  revision: number;
}

/**
 * The kept conversation a person was shown before agreeing to let it go
 * (#18358): a forget clears the lane only while its pointer still says this.
 */
export interface KeptLaneIdentity {
  agentId: string;
  agentSessionId: string;
  capturedAt: number;
  /** The lane's launch revision when it was read; every launch into it or discard moves it. */
  revision: number;
}

/**
 * How forgetting a stopped lane's kept conversation went (#18358). Refused
 * with nothing changed: `none` keeps nothing, `running` has an assistant
 * running or starting there, `busy` is being resumed or captured, `changed`
 * keeps another conversation than the one named.
 */
/** Told which conversation a lane let go of, so a view drops only its copy of that one. */
export type KeptLaneForgottenListener = (
  projectId: string,
  slot: number,
  conversation: { agentId: string; agentSessionId: string }
) => void;

export type ForgetKeptLaneOutcome =
  | { status: "forgotten" }
  | { status: "refused"; reason: "none" | "running" | "busy" | "changed" };

/** What `claimLaneResume` got: the lane's pointer, or why there is none to take. */
export type LaneResumeClaim =
  | {
      status: "claimed";
      agentId: string;
      agentSessionId: string;
      cwd: string;
      claimId: string;
      /** Whether the claim still holds the pointer: a discard drops it. */
      holds(): boolean;
      /** Hands an unspent claim back and ends the resume's mark; runs once. */
      release(): Promise<void>;
    }
  /** No conversation kept in the lane. */
  | { status: "none" }
  /** An assistant runs in the lane, or is starting there. */
  | { status: "occupied" }
  /** Another resume of the lane is under way, main's or a view's. */
  | { status: "resuming" };

export interface ProvisionResult {
  sessionId: string;
  sessionPath: string;
  token: string;
  tier: HelpAssistantTier;
  mcpUrl: string | null;
  windowId: number;
}

/** Why a help session stopped being the one its lane runs. */
export type HelpSessionEndReason =
  | "probe-failed"
  | "revoked"
  | "displaced"
  | "relaunched"
  | "discarded";

export interface HelpSessionEndedEvent {
  projectId: string;
  slot: number;
  sessionId: string;
  reason: HelpSessionEndReason;
}

/** The help session a lane is running right now, with the PTY it is bound to. */
export interface RunningLaneSession {
  sessionId: string;
  terminalId: string;
  projectViewWebContentsId: number;
  /** Who asked for it, when the host started it with no view. */
  startedBy?: HelpSessionStartedBy;
}

export interface RunningLane {
  projectId: string;
  slot: number;
  agentId: string;
  /**
   * Pinned to a view, which its Daintree tools run through; false while it
   * waits for one. A link that dropped leaves it pinned until the host gives
   * that session up, so true is the pin, not proof the view answers.
   */
  attached?: boolean;
}

/**
 * What a take-over learns about a detached assistant's PTY (#13360): enough
 * for the new view to show the running pane without asking the pty-host
 * itself, which refuses assistant terminals to a generic reconnect.
 */
export interface HelpAdoptProbe {
  cwd?: string;
  title?: string;
  agentState?: string;
  waitingReason?: string;
  lastStateChange?: number;
  cols?: number;
  rows?: number;
}

/**
 * Where main sends the conversation each Assistant's creations are held under
 * (#17919): bound once a lane's spawn settles which conversation it runs, and
 * forgotten once its lane can no longer resume it.
 */
export interface ConversationOwnershipListener {
  bind(helpSessionId: string, conversationOwnershipId: string): void;
  forget(conversationOwnershipId: string): void;
}

/** How a handover of coordination between lanes went (#18143): written, or refused with why. */
export type LaneHandover = { written: Promise<void> } | { refused: "starting" | "unheld" };

/** A conversation a lane ran, by what its resume would name and the ownership id it was given. */
interface LaneConversation {
  agentId: string;
  agentSessionId: string;
  conversationOwnershipId: string;
}

/**
 * A lane's live run (#18177): the terminal it runs in, and whether the lane's
 * pointer is known to name the conversation it runs. Followed for every lane,
 * so choosing to keep one running later marks only what is known of its run;
 * only a kept lane's confirmed run is marked on disk for the next launch. A
 * fork never is: its pointer names the conversation it forked from, and a quit
 * capture may hand that same id back. A run the PTY host replayed may be on
 * another conversation, until a capture says which.
 */
interface LaneRun {
  terminalId: string;
  confirmed: boolean;
  /** False for a fork, which no capture can confirm. */
  confirmable: boolean;
}

/** The PTY events that end or unsettle a kept lane's run (#18177). */
type StandingRunEvents = Pick<PtyClient, "on" | "off">;

/**
 * The global assistant's switch to an earlier conversation (#18169): its exact
 * id, and the ownership id the seat's work was held under when the person
 * asked, read before the run it replaces was stopped.
 */
export interface LaneConversationSwitch {
  agentSessionId: string;
  work: string | undefined;
}

export interface AssistantLaneSnapshot {
  slotKey: string;
  agentSessionId: string;
  /**
   * The lane's conversation revision: bumped by a relaunch or a discard, never
   * by a capture refining the same conversation, so a discard + fresh relaunch
   * is told apart even when both ids are empty.
   */
  revision: number;
}

/** What a session's launch was settled on (#18600), which its spawn is held to. */
export interface SettledLaunchPreset {
  /** Absent: the launch follows the agent's default. */
  presetId?: string | null;
  /** Absent: the launch resolves the account itself. */
  accountId?: string | null;
  /** Where the named preset is defined. */
  source?: AgentPresetSource;
  /** A conversation being reopened whose own preset was never kept. */
  unrecorded?: string;
}

interface HelpSessionRecord {
  sessionId: string;
  token: string;
  windowId: number;
  projectViewWebContentsId: number;
  projectId: string;
  /**
   * The assistant lane this record owns (#12108). Required — every internal
   * lookup that used to key on `projectId` alone now keys on
   * `assistantSlotKey(projectId, slot)`, and a record whose lane were unknown
   * could neither be displaced by its successor nor protected from its
   * siblings.
   */
  slot: number;
  projectPath: string;
  sessionPath: string;
  agentId: string;
  tier: HelpAssistantTier;
  /**
   * Snapshot at provision time of the user's CLI bypass preference. Consumed
   * by `lifecycle.ts` to decide whether to append `--dangerously-skip-permissions`
   * to the spawn command. Decoupled from `tier` so a `tier="action"` session
   * can still bypass Claude's confirmation gate (and vice versa).
   */
  bypassPermissions: boolean;
  createdAt: number;
  revoked: boolean;
  /**
   * Set when a revoke starts. `revoked` only lands after the capture's
   * graceful-kill await, and the bearer has to stay valid for that capture, but
   * the lane has stopped being reachable the moment its teardown began.
   */
  ending?: boolean;
  /**
   * When this assistant last had no view: started without one (#13511), or
   * its view went while its PTY was running (#13360). A host assistant
   * outlives its view the way the host's grid agents do; it keeps its PTY,
   * bearer and lane, is pinned to `NO_VIEW_HANDLE` so its tool calls run on
   * the host, and waits for the next view of its own project to take it over.
   */
  detachedAt?: number;
  /**
   * Set once this assistant has run with no view (#13511), and never cleared:
   * a view that takes it over and then goes leaves it detached again rather
   * than ending it. An assistant a local view launched never has it, so
   * closing that view ends it as before.
   */
  outlivesView?: true;
  /**
   * The lane claim this launch's view took for it before it spawned (#14981):
   * by a cold restore before provisioning, or by a named resume after. Main
   * lets go of exactly this claim when it ends the launch itself (an orphan
   * sweep, a displacement, a refused resume), and never a later one.
   */
  heldClaimId?: string;
  /** Whether its view still drives the project (`ProvisionInput.viewDrives`). */
  viewDrives?: () => boolean;
  /** Who asked for it, when the host started it with no view (#13511). */
  startedBy?: HelpSessionStartedBy;
  /**
   * Provisioned to reopen its lane's kept conversation from main (#16753,
   * #16763): until it spawns, a discard of the lane revokes it.
   */
  resumingLane?: true;
  /**
   * Whether the assistant panel was open when the view went, frozen at that
   * moment: the next view mounts with its panel closed and reports so before
   * it asks, and that report must not cost the user the reopen (#10815).
   */
  panelOpenAtDetach?: boolean;
  /**
   * The conversation this lane's PTY is running, once known: the id assigned
   * at spawn (Claude's `--session-id`, or the id a resume reopened), or one a
   * quit-time capture scraped (#13205). Seeds the capture placeholder so an
   * eviction never downgrades a known id to the empty sentinel.
   */
  agentSessionId?: string;
  /**
   * The ownership id main gave the conversation this session runs (#17919),
   * set at its spawn: the lane's own when it resumed that conversation, a new
   * one when it started fresh. Unset for an agent that can't resume.
   */
  conversationOwnershipId?: string;
  /** The preset whose launcher its spawn ran through (#18595), kept with the conversation. */
  agentLauncherPresetId?: string;
  /** What its spawn ran on (#18600), kept with the conversation. */
  launchPreset?: ConversationLaunchPreset;
  /** What its launch was settled on (#18600): the spawn is refused on anything else. */
  settledPreset?: SettledLaunchPreset;
  /** The earlier conversation the global assistant was asked to switch to (#18169). */
  switchingTo?: LaneConversationSwitch;
  /**
   * Its spawn reopened that conversation and waits to be confirmed before the
   * switch is written. Until the switch is written, or the spawn turns out to
   * run something else, the lane still points where it did.
   */
  switchStaged?: true;
  /**
   * Its spawn reopened the conversation the lane's pointer already names, and
   * nothing has shown that run working yet (#18358). Until something does, the
   * pointer keeps the date it had, so a resume that fails never buys the
   * conversation another stretch before it expires.
   */
  resumeUnconfirmed?: true;
  /**
   * Renderer `ActionContext` snapshot bound at provision time. Returned by
   * `getActionContextForToken` so the MCP handshake can pin every tool call
   * to the worktree/terminal the user had focused when they launched the
   * assistant (#8317). Undefined when the renderer didn't supply one.
   */
  actionContext?: ActionContext;
  /** Computed at provision for codex sessions; consumed by lifecycle.ts. */
  codexLaunchArgs?: string[];
  /** Computed at provision for copilot sessions; consumed by lifecycle.ts. */
  copilotLaunchArgs?: string[];
  /**
   * Claude sessions only: the per-lane `--mcp-config` file holding this lane's
   * literal bearer. Lives inside the shared session directory under
   * `ASSISTANT_LANE_CONFIG_DIR`, is removed on revoke, and is what lets a
   * project's lanes share one cwd without sharing one `.mcp.json`.
   */
  laneMcpConfigPath?: string;
  /** Computed at provision for claude sessions; consumed by lifecycle.ts. */
  claudeLaunchArgs?: string[];
  /** Computed at provision for antigravity sessions; consumed by lifecycle.ts. */
  antigravityLaunchArgs?: string[];
  /**
   * The MCP server names the user's assistant folder handed this session, so
   * no plugin server is handed over under one of them.
   */
  userMcpServerNames: readonly string[];
  /**
   * Per-session scratch directory under
   * `userData/assistant-scratch/<instanceId>/<sessionId>/`. Cleared on every
   * app start; injected into the PTY spawn env as `DAINTREE_ASSISTANT_SCRATCH_DIR`
   * and mentioned in the per-agent CLAUDE.md / AGENTS.md addendum.
   */
  scratchPath: string;
  /**
   * Durable per-project bucket under `userData/assistant-run-checkpoints/`. Unlike
   * `scratchPath` it survives app restarts; keyed by the immutable project id so a
   * folder move or a Claude/Codex switch keeps the same store.
   */
  runCheckpointPath: string;
}

/** Conversation ownership (#17919), held by the MCP server's ownership ledger. */
export function conversationOwnershipFor(
  service: Pick<McpServerService, "bindHelpConversation" | "forgetAssistantConversation">
): ConversationOwnershipListener {
  return {
    bind: (helpSessionId, conversationOwnershipId) =>
      service.bindHelpConversation(helpSessionId, conversationOwnershipId),
    forget: (conversationOwnershipId) =>
      service.forgetAssistantConversation(conversationOwnershipId),
  };
}

function laneOfSlotKey(slotKey: string): { projectId: string; slot: number } | null {
  const slot = slotFromSlotKey(slotKey);
  return slot === null ? null : { projectId: projectIdFromSlotKey(slotKey), slot };
}

/** The ownership id a pointer write carries for the conversation `record` runs (#17919). */
function ownershipOf(record: HelpSessionRecord): { conversationOwnershipId?: string } {
  return record.conversationOwnershipId !== undefined
    ? { conversationOwnershipId: record.conversationOwnershipId }
    : {};
}

/** What a pointer write keeps of the launcher (#18595) and preset (#18600) `record` runs on. */
function launchChoiceOf(
  record: HelpSessionRecord
): Pick<PendingHelpHibernation, "agentLauncherPresetId" | "launchPreset"> {
  return {
    ...(record.agentLauncherPresetId !== undefined && {
      agentLauncherPresetId: record.agentLauncherPresetId,
    }),
    ...(record.launchPreset !== undefined && { launchPreset: record.launchPreset }),
  };
}

function projectPathHash(projectPath: string): string {
  return createHash("sha256").update(projectPath).digest("hex").slice(0, PROJECT_HASH_LEN);
}

const SAFE_AGENT_DIR_KEY = new RegExp(`^${ASSISTANT_AGENT_DIR_KEY_PATTERN}$`);
const DIGEST_AGENT_DIR_KEY = new RegExp(`^[0-9a-f]{${PROJECT_HASH_LEN}}$`);

/**
 * Agents whose lanes can't share a directory. Antigravity reads its MCP
 * servers only from `<cwd>/.agents/mcp_config.json` and expands no env vars
 * there, so a lane's literal bearer has to sit in that one fixed file, and two
 * lanes in one cwd would overwrite each other's credentials.
 */
const PER_LANE_DIR_AGENT_IDS: ReadonlySet<string> = new Set(["antigravity"]);

/**
 * What qualifies an agent's session directory: null for Claude, which keeps
 * the bare project hash (see `shared/config/assistantSlots.ts`); the id itself
 * for an id that is already a safe, bounded directory name (every built-in);
 * otherwise a digest. A user-defined id may carry uppercase, dots or any
 * length, and two that differ only by case would share one directory on a
 * case-insensitive filesystem. An id shaped like a digest is digested too, so
 * a literal id can never land on another agent's digest.
 */
export function assistantAgentDirKey(agentId: string): string | null {
  if (agentId === "claude") return null;
  if (
    agentId.length <= ASSISTANT_AGENT_DIR_KEY_MAX_LENGTH &&
    SAFE_AGENT_DIR_KEY.test(agentId) &&
    !DIGEST_AGENT_DIR_KEY.test(agentId)
  ) {
    return agentId;
  }
  return createHash("sha256").update(agentId).digest("hex").slice(0, PROJECT_HASH_LEN);
}

function agentSessionDirName(pathHash: string, agentId: string, slot: number): string {
  return assistantSessionDirName(
    pathHash,
    assistantAgentDirKey(agentId),
    PER_LANE_DIR_AGENT_IDS.has(agentId) ? slot : null
  );
}

export class HelpSessionService {
  private readonly sessionsByToken = new Map<string, HelpSessionRecord>();
  private readonly sessionsById = new Map<string, HelpSessionRecord>();
  /**
   * The run each schedule-started session was provisioned for (#16169), kept
   * past its revocation: a worker launch it asked for while the run was open
   * can be answered after the session ends, and still belongs to that run.
   * Session ids are minted per provision, so an entry never names a successor.
   */
  private readonly scheduledRunBySession = new Map<string, { scheduleId: string; runId: string }>();
  private readonly sessionFiles = new AssistantSessionFiles({
    byToken: (token) => this.sessionsByToken.get(token),
    bySessionId: (sessionId) => this.sessionsById.get(sessionId),
    all: () => this.sessionsByToken.values(),
  });
  // Per-project-path serialization — concurrent provisions for the same
  // project (e.g. two windows opening the assistant simultaneously) would
  // otherwise race the .mcp.json overwrite, producing a Claude instance
  // authenticating with the wrong session record.
  private readonly provisionLocks = new Map<string, Promise<void>>();
  // Single-backend invariant (#7509), scoped to a lane since #12108: at most
  // one assistant PTY per (project, slot) at any given time. The renderer's
  // cooperative cleanup paths (removePanel, gracefulKill on hibernate,
  // visibilitychange tearDown) are fire-and-forget and can drop the kill IPC,
  // leaving an orphan PTY that keeps dispatching MCP tool calls under a
  // still-valid bearer. These maps let the main process displace prior
  // backends regardless of what the renderer did.
  //
  // Narrowing the key from project to lane does not weaken the property: the
  // decisive step is removing the record from `sessionsByToken` BEFORE the
  // fire-and-forget kill, so a lost kill IPC still leaves an orphan whose
  // bearer no longer validates. What changes is only which sessions count as
  // priors — a sibling in another lane is a live session the user asked for,
  // not an orphan.
  private readonly activeHelpTerminalBySlotKey = new Map<string, string>();
  private readonly terminalBySessionId = new Map<string, string>();
  private mcpRegistry: WindowRegistry | null = null;
  private ptyClient: PtyKillClient | null = null;
  private assistantControlWired = false;
  private pendingHibernationStore: PendingHelpHibernationStore | null = null;
  // #9639: tracks the in-flight capture owner per lane (slot key →
  // sessionId) while `gracefulKill` is outstanding. A placeholder
  // pending-hibernation entry is written synchronously before the kill so a
  // racing project switch-back resumes instead of fresh-launching; this map
  // decides who is allowed to overwrite/clear that placeholder afterwards so a
  // mid-kill displacement can't let a stale resume ID shadow the new session.
  // In-memory only — no in-flight capture is meaningful across an app restart.
  private readonly pendingCapturesBySlotKey = new Map<string, string>();
  // Capture-revokes still inside their gracefulKill await, by session id. One
  // renderer death can reach `revokeSession` more than once — the renderer-gone
  // hook, then the eviction or window-close that follows it (#12954) — and the
  // record stays in `sessionsById` until the await settles, so a second call
  // would pass the `revoked` guard and graceful-kill the same PTY again. Later
  // capture calls join the first instead.
  private readonly captureRevokesInFlight = new Map<string, Promise<void>>();
  // #11477/#13205: the live claim on each lane's pending entry, taken by
  // `takePendingHibernation` and released by `restorePendingHibernation` (an
  // aborted launch), the resumed spawn (`recordLaneLaunchForToken`), an
  // explicit discard, or the owning view's death. The entry itself stays in
  // the store throughout; the claim is only the single-winner gate (#10819).
  //
  // `claimId` + `ownerWebContentsId` make the release a compare-and-swap on the
  // specific take rather than on the lane, so a duplicate or late release can
  // never free a claim a later take holds. In-memory only.
  private readonly claimsBySlotKey = new Map<
    string,
    { claimId: string; ownerWebContentsId: number | null }
  >();
  // Which conversation each lane's pointer is on, as a counter bumped by every
  // relaunch and discard (#13205). Shutdown's late captures compare it, so one
  // can't land on a conversation that replaced the one it was captured from.
  private readonly laneRevisionBySlotKey = new Map<string, number>();
  /** The id a running lane had filled in while it ran, and the launch it belongs to. */
  private readonly liveCaptureBySlotKey = new Map<
    string,
    { revision: number; agentSessionId: string }
  >();
  // The latest launch into each lane that kept nothing, with the pointer it
  // wrote and the revision after it (#18497). Held apart from the session, so
  // a spawn proven never to have run can give the lane back after a view's
  // probe revoked its session. Any later launch in the lane replaces it.
  private readonly vacantLaneLaunches = new Map<
    string,
    {
      sessionId: string;
      terminalId: string | undefined;
      entry: PendingHelpHibernation;
      revision: number;
    }
  >();
  // #10815: per-project assistant-panel visibility, reported by the renderer
  // whenever its `isOpen` changes. Read at capture time to stamp
  // `panelWasOpen` onto the eviction hibernation entry so cold switch-back can
  // auto-reopen + auto-resume only when the panel was actually open. In-memory
  // only — a panel-open state has no meaning across an app restart.
  // Keyed by projectId (not webContents/window) on purpose: the
  // pending-hibernation store and its resume token are themselves projectId-
  // scoped (one entry per project regardless of how many windows view it), so
  // "was the assistant open for this project" is the matching granularity. In a
  // multi-window/same-project setup the last reporter wins, which at worst
  // reopens a panel both windows would resume into the same shared session.
  private readonly panelOpenByProjectId = new Map<string, boolean>();
  /**
   * Which workspaces have the assistant actually ON SCREEN, as opposed to
   * merely open. Focus mode slides the panel off-canvas without touching
   * `isOpen` (`AppLayout`'s `showAssistant`), so the two answers differ and the
   * tallies want this one.
   */
  private readonly panelVisibleByProjectId = new Map<string, boolean>();
  private onMcpSessionRevokedFn: ((token: string, sessionId: string) => void) | null = null;
  private conversationOwnership: ConversationOwnershipListener | null = null;
  // The conversation each lane ran before its pointer moved to another (#17919),
  // one per lane: picking it back reopens what it launched, and the lane moving
  // on again, or being cleared, forgets it.
  private readonly previousConversationBySlotKey = new Map<string, LaneConversation>();
  private readonly sessionEndedListeners = new Set<(event: HelpSessionEndedEvent) => void>();
  private readonly sessionReattachedListeners = new Set<(lane: RunningLane) => void>();
  // Lanes main is resuming with no view (#16753, #16763), from the claim to
  // its release by `claimLaneResume`.
  private readonly resumingSlotKeys = new Set<string>();
  private readonly laneDetachedListeners = new Set<(projectId: string) => void>();
  private readonly keptLaneForgottenListeners = new Set<KeptLaneForgottenListener>();
  // Each lane's live run (#18177), by slot key.
  private readonly laneRuns = new Map<string, LaneRun>();
  // The runs an orderly quit is stopping (#18177): their ends from then on are
  // the quit's, not the lanes', so the next launch still brings them back.
  private quitHeldTerminals: ReadonlySet<string> | null = null;
  private unwatchStandingRuns: (() => void) | null = null;
  private standingRunsPty: StandingRunEvents | null = null;
  private onMcpSessionRepinnedFn: ((token: string) => void) | null = null;
  private onSessionCliRestartingFn: ((token: string, sessionId: string) => void) | null = null;
  private disposed = false;
  private projectMetadataReader: ProjectMetadataReader | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  setMcpRegistry(registry: WindowRegistry): void {
    this.mcpRegistry = registry;
  }

  setPtyClient(client: PtyKillClient | null): void {
    this.ptyClient = client;
  }

  setProjectMetadataReader(reader: ProjectMetadataReader | null): void {
    this.projectMetadataReader = reader;
  }

  /**
   * Wire the eager MCP-session teardown invoked on revoke (#9151). Given the
   * revoked help session's raw bearer token and its session id, the callback
   * drops the live MCP session(s) it owns, which never idle out (#18517), so
   * tier/grants/pin don't linger, and revokes the ownership principal its
   * records are held under (#12993). Invoked in the same synchronous step that
   * removes the token from `sessionsByToken`. Idempotent — re-set on every
   * `ensureMcpServerReady`.
   */
  setOnMcpSessionRevoked(cb: ((token: string, sessionId: string) => void) | null): void {
    this.onMcpSessionRevokedFn = cb;
  }

  /** Wire where conversation ownership goes (#17919). Idempotent, like the revoke callback. */
  setConversationOwnershipListener(listener: ConversationOwnershipListener | null): void {
    this.conversationOwnership = listener;
  }

  /** The ownership id of the conversation a live help session runs (#17919), or null. */
  getConversationOwnershipId(sessionId: string): string | null {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    return record.conversationOwnershipId ?? null;
  }

  /**
   * Hear every help session that stops being the one its lane runs: revoked,
   * displaced, relaunched onto another PTY, discarded, or never live because
   * its probe failed. Unlike {@link setOnMcpSessionRevoked} this takes any
   * number of listeners, never sees the bearer, and a throwing listener can't
   * stop the others or the teardown around it.
   */
  addSessionEndedListener(listener: (event: HelpSessionEndedEvent) => void): () => void {
    this.sessionEndedListeners.add(listener);
    return () => {
      this.sessionEndedListeners.delete(listener);
    };
  }

  /**
   * A view took over an assistant that had none (#13360, #13392): calls it
   * made in between failed, so what it was in the middle of may need telling
   * again. Same listener rules as `addSessionEndedListener`.
   */
  addSessionReattachedListener(listener: (lane: RunningLane) => void): () => void {
    this.sessionReattachedListeners.add(listener);
    return () => {
      this.sessionReattachedListeners.delete(listener);
    };
  }

  /**
   * A project gained a running assistant with no view (#13511): its view went,
   * or one the host started got its PTY. What the view that drives the project
   * may now take over.
   */
  addLaneDetachedListener(listener: (projectId: string) => void): () => void {
    this.laneDetachedListeners.add(listener);
    return () => {
      this.laneDetachedListeners.delete(listener);
    };
  }

  /**
   * A stopped lane's kept conversation was forgotten on purpose (#18358), so
   * views drop the copy they mirror of it.
   */
  addKeptLaneForgottenListener(listener: KeptLaneForgottenListener): () => void {
    this.keptLaneForgottenListeners.add(listener);
    return () => {
      this.keptLaneForgottenListeners.delete(listener);
    };
  }

  /**
   * One of this machine's project views finished loading (#13511). A view
   * passed over while it crashed or loaded may now take over its project's
   * assistant left with no view, so each project with one is announced again.
   */
  noteViewReady(): void {
    for (const projectId of this.detachedProjectIds()) this.emitLaneDetached(projectId);
  }

  private emitLaneDetached(projectId: string): void {
    for (const listener of [...this.laneDetachedListeners]) {
      try {
        listener(projectId);
      } catch (err) {
        console.warn("[HelpSessionService] Lane-detached listener failed:", err);
      }
    }
  }

  private emitSessionEnded(
    record: Pick<HelpSessionRecord, "projectId" | "slot" | "sessionId">,
    reason: HelpSessionEndReason
  ): void {
    const event: HelpSessionEndedEvent = {
      projectId: record.projectId,
      slot: record.slot,
      sessionId: record.sessionId,
      reason,
    };
    for (const listener of [...this.sessionEndedListeners]) {
      try {
        listener(event);
      } catch (err) {
        console.warn("[HelpSessionService] Session-ended listener failed:", record.sessionId, err);
      }
    }
  }

  /** Every lane with a running assistant, in the terms `getRunningLaneSession` uses. */
  listRunningLanes(): RunningLane[] {
    const lanes: RunningLane[] = [];
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.ending) continue;
      const terminalId = this.activeHelpTerminalBySlotKey.get(
        assistantSlotKey(record.projectId, record.slot)
      );
      if (!terminalId || this.terminalBySessionId.get(record.sessionId) !== terminalId) continue;
      lanes.push({
        projectId: record.projectId,
        slot: record.slot,
        agentId: record.agentId,
        attached: record.detachedAt === undefined,
      });
    }
    return lanes;
  }

  /**
   * The session `(projectId, slot)` is running now: live, not being torn down,
   * and bound to the PTY that is the lane's active terminal. Null when the lane
   * has no running assistant. Reports only; never provisions or launches.
   */
  getRunningLaneSession(projectId: string, slot: number): RunningLaneSession | null {
    const terminalId = this.activeHelpTerminalBySlotKey.get(assistantSlotKey(projectId, slot));
    if (!terminalId) return null;
    for (const record of this.sessionsById.values()) {
      if (record.projectId !== projectId || record.slot !== slot) continue;
      if (record.revoked || record.ending) continue;
      if (this.terminalBySessionId.get(record.sessionId) !== terminalId) continue;
      return {
        sessionId: record.sessionId,
        terminalId,
        projectViewWebContentsId: record.projectViewWebContentsId,
        ...(record.startedBy ? { startedBy: { ...record.startedBy } } : {}),
      };
    }
    return null;
  }

  /**
   * Wire the MCP transport reset run when a view takes a running assistant
   * over (#13360). A transport snapshots its pin when it is built, so the only
   * way to move the assistant's tool calls to the new view is to retire its
   * transports: the client reconnects with the same bearer, and the handshake
   * pins it to the view the record now names. Unlike the revoke callback this
   * must leave the bearer's ownership principal alone, or everything the
   * assistant launched would stop being its own. Idempotent re-set.
   */
  setOnMcpSessionRepinned(cb: ((token: string) => void) | null): void {
    this.onMcpSessionRepinnedFn = cb;
  }

  /**
   * Wire what the MCP server does when a session's CLI is about to start over
   * on the same bearer (#18553): in another terminal, or in the same one after
   * its PTY host crashed. Idempotent re-set.
   */
  setOnSessionCliRestarting(cb: ((token: string, sessionId: string) => void) | null): void {
    this.onSessionCliRestartingFn = cb;
  }

  private noteCliRestarting(record: HelpSessionRecord): void {
    try {
      this.onSessionCliRestartingFn?.(record.token, record.sessionId);
    } catch (err) {
      console.warn("[HelpSessionService] Resetting a restarted assistant's MCP failed:", err);
    }
  }

  setPendingHibernationStore(store: PendingHelpHibernationStore | null): void {
    this.pendingHibernationStore = store;
    if (store) this.markPendingHibernationStoreWired?.();
  }

  private markPendingHibernationStoreWired: (() => void) | null = null;
  private readonly pendingHibernationStoreWired = new Promise<void>((resolve) => {
    this.markPendingHibernationStoreWired = resolve;
  });

  /**
   * Whether the resume pointers read at boot are wired in, once they are or
   * after `timeoutMs` if they never are: a lane read before then would say it
   * keeps nothing when it does (#18142).
   */
  /** Resolves once the resume pointers read at boot are wired in, however long that takes. */
  pendingHibernationStoreReady(): Promise<void> {
    return this.pendingHibernationStore ? Promise.resolve() : this.pendingHibernationStoreWired;
  }

  whenPendingHibernationStoreWired(timeoutMs = 5_000): Promise<boolean> {
    if (this.pendingHibernationStore) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      void this.pendingHibernationStoreWired.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * #10815: record whether the assistant panel is currently open for a
   * project, reported by the renderer on every `isOpen` change. Consulted at
   * eviction-capture time to decide whether the cold switch-back should
   * auto-reopen and auto-resume. In-memory only.
   *
   * `isVisible` is the same panel's on-screen state, which is a different
   * question: focus mode parks the panel off-canvas with `isOpen` left true so
   * exiting focus mode can bring it back. Kept as a second map rather than
   * folded into the first because the cold-resume decision genuinely wants the
   * open one — a panel the user parked for a gesture is still a panel they
   * expect to find when they come back. Defaults to `isOpen` so a caller that
   * doesn't distinguish them (and every stored report from before this split)
   * behaves as it always did.
   *
   * Returns whether the VISIBLE answer moved, so the caller can push the
   * tallies that read it instead of waiting out a poll interval.
   */
  reportPanelOpen(projectId: string, isOpen: boolean, isVisible: boolean = isOpen): boolean {
    if (!projectId) return false;
    if (isOpen) {
      this.panelOpenByProjectId.set(projectId, true);
    } else {
      this.panelOpenByProjectId.delete(projectId);
    }

    const was = this.panelVisibleByProjectId.get(projectId) === true;
    if (isVisible) {
      this.panelVisibleByProjectId.set(projectId, true);
    } else {
      this.panelVisibleByProjectId.delete(projectId);
    }
    return was !== isVisible;
  }

  /**
   * Whether this workspace's assistant panel is on screen, as last reported by
   * its renderer.
   *
   * Read by the project tallies to decide whether the assistant has anything to
   * say about a row. A hidden panel keeps its PTY until the idle-hibernate
   * timer fires, and a session nobody can see is not a state anyone can act on
   * — reporting it left projects claiming "Assistant waiting" for a panel the
   * user had deliberately put away.
   *
   * Unreported reads as hidden, which is the conservative answer here: a
   * project whose view has never mounted the panel this session has no
   * assistant on screen either. Every way this can go stale — a view evicted
   * without a parting report, two windows on one project where the last
   * reporter wins — leaves a `true` behind rather than a `false`, so the
   * failure mode is a row that keeps reporting an assistant, which is where
   * this surface stood before the gate existed.
   */
  isPanelVisible(projectId: string): boolean {
    if (!projectId) return false;
    return this.panelVisibleByProjectId.get(projectId) === true;
  }

  validateToken(token: string): HelpAssistantTier | false {
    if (!token) return false;
    const record = this.sessionsByToken.get(token);
    if (!record) return false;
    if (record.revoked) return false;
    return record.tier;
  }

  /**
   * Binds a freshly spawned PTY terminal id to its help-session token. Called
   * from the lifecycle spawn handler after `validateToken` confirms the
   * launch is a help session, so the main process owns the terminalId↔session
   * association without depending on a renderer-issued `help.markTerminal`
   * round-trip. Returns false for unknown or revoked tokens — the spawn
   * handler treats that as a hard failure (the token was revoked between
   * provision and spawn — almost certainly a stale resume against a session
   * that was already displaced).
   *
   * If a different terminal was already bound for the same project, kills it
   * here too. This is the second line of defense behind the displacement in
   * `doProvision`: covers the renderer race where a new spawn arrives before
   * a prior provision's terminal binding was recorded.
   *
   * `expectedAgentId` is the cross-agent token-reuse check. Claude, Codex and
   * Copilot each get it for free from their launch-arg getters, which return
   * `null` when the token belongs to another agent's session; an `env-only`
   * agent has no such getter, so without this a token minted for one env-only
   * session could bind a terminal running a different one (#12262).
   */
  markTerminalForToken(token: string, terminalId: string, expectedAgentId?: string): boolean {
    if (!token || !terminalId) return false;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return false;
    if (expectedAgentId !== undefined && record.agentId !== expectedAgentId) return false;

    // The lane comes from the authenticated record, never from the caller — a
    // renderer-supplied slot here could evict a sibling lane's PTY using a
    // bearer that was only ever issued for its own.
    const slotKey = assistantSlotKey(record.projectId, record.slot);
    const priorTerminal = this.terminalBySessionId.get(record.sessionId);
    const existingTerminal = this.activeHelpTerminalBySlotKey.get(slotKey);
    if (existingTerminal && existingTerminal !== terminalId) {
      this.revokeLanePluginGrants(existingTerminal);
      this.killTerminal(existingTerminal, "help-session-displaced");
      this.removeTerminalFromMaps(existingTerminal);
    }
    if (priorTerminal && priorTerminal !== terminalId) this.revokeLanePluginGrants(priorTerminal);

    this.activeHelpTerminalBySlotKey.set(slotKey, terminalId);
    this.terminalBySessionId.set(record.sessionId, terminalId);
    // The same bearer now drives a different PTY: whatever reached the old run
    // must not carry over to this one.
    if (priorTerminal && priorTerminal !== terminalId) {
      this.noteCliRestarting(record);
      this.emitSessionEnded(record, "relaunched");
    }
    if (record.detachedAt !== undefined) this.emitLaneDetached(record.projectId);
    return true;
  }

  /**
   * Drops a terminal id from the help-session indexes without revoking the
   * session record. Used by the spawn handler's catch block when the PTY
   * spawn never landed — the session is still valid (caller may retry),
   * but this terminalId is dead.
   */
  unbindTerminal(terminalId: string): void {
    if (!terminalId) return;
    this.removeTerminalFromMaps(terminalId);
  }

  /**
   * The lane `terminalId` currently serves, or null when it serves none.
   *
   * Null is the meaningful answer for a displaced backend whose kill has not
   * landed yet: `displacePriorSessions` drops the record synchronously, so a
   * corpse resolves to no lane while its live successor resolves to one. That
   * is what lets project status rank concurrent assistants by attention
   * without a mid-kill corpse outranking them (see `projectAgentCounts`).
   */
  getSlotForTerminal(terminalId: string): number | null {
    if (!terminalId) return null;
    for (const [sessionId, boundId] of this.terminalBySessionId.entries()) {
      if (boundId !== terminalId) continue;
      const record = this.sessionsById.get(sessionId);
      if (record && !record.revoked) return record.slot;
    }
    return null;
  }

  /**
   * Reports whether `terminalId` is currently the active help-session PTY
   * for any lane. The PtyEventRouter's `terminal-pid` callback uses this
   * to filter help-session terminals into the Windows Job Object so the OS
   * reaps the agent tree on a hard Daintree crash (#7526). Returns false
   * once the binding is dropped (revoke / displace / unbind) — a late PID
   * arrival for a torn-down session is treated as a non-help terminal.
   */
  isHelpTerminal(terminalId: string): boolean {
    if (!terminalId) return false;
    for (const boundId of this.activeHelpTerminalBySlotKey.values()) {
      if (boundId === terminalId) return true;
    }
    return false;
  }

  /**
   * Every assistant backend bound to `projectId` — each one's PTY, the
   * WebContents the session pinned at provision time, and its lane — in slot
   * order. Empty when the project has no unrevoked help session with a spawned
   * terminal.
   *
   * Returns all lanes rather than a single winner (#12108) because callers use
   * this as a floor: with concurrent sessions a lane whose PTY has exited must
   * not mask a live sibling, or reclaiming the project would kill the sibling
   * — the #11807 regression in a new shape.
   *
   * ProjectViewManager's eviction policy reads this synchronously to keep the
   * view hosting a running assistant out of the routine LRU candidate pool
   * (#11157): destroying that view fires `onViewEvicted` →
   * `revokeByWebContentsId` → `gracefulKill`, tearing down the whole PTY
   * process tree, so every sub-agent and background shell the assistant spawned
   * dies with it. A grid terminal has no such coupling (its PTY lives in the
   * pty-host and reconnects on switch-back), which is why the floor is scoped
   * to help sessions rather than to `hasActiveAgent()` at large.
   *
   * `webContentsId` is the same pin `revokeByWebContentsId` matches on, so the
   * caller can protect exactly the view whose eviction would do the killing —
   * a second window's cached view of the same project kills nothing and stays
   * an ordinary LRU candidate.
   *
   * NOT a liveness signal on its own: the binding is dropped on revoke,
   * displacement, and unbind, but nothing drops it when the PTY exits under its
   * own steam (the orphan sweep deliberately skips bound sessions). Callers
   * must cross-check `terminalId` against a registry that tracks PTY exits, or
   * an assistant the user quit would pin its view forever.
   */
  getAssistantBackends(
    projectId: string
  ): Array<{ terminalId: string; webContentsId: number; slot: number }> {
    if (!projectId) return [];
    const backends: Array<{ terminalId: string; webContentsId: number; slot: number }> = [];
    for (const slot of ASSISTANT_SLOTS) {
      const terminalId = this.activeHelpTerminalBySlotKey.get(assistantSlotKey(projectId, slot));
      if (!terminalId) continue;
      for (const record of this.sessionsById.values()) {
        if (record.revoked) continue;
        // Match on the project and lane too, not just the terminal id: nothing
        // enforces terminal-id uniqueness across projects, and picking up
        // another project's record would return the wrong pin — which reads as
        // "this view isn't the pinned one" and hands the running assistant
        // back to the LRU.
        if (record.projectId !== projectId || record.slot !== slot) continue;
        if (this.terminalBySessionId.get(record.sessionId) !== terminalId) continue;
        backends.push({ terminalId, webContentsId: record.projectViewWebContentsId, slot });
        break;
      }
    }
    return backends;
  }

  /**
   * Looks up the renderer WebContents id pinned to a help-session bearer at
   * provision time. The MCP server uses this at handshake to pin each
   * transport session to the window that minted it, so a tool call from the
   * assistant in window A can never be routed to window B's renderer (#7002).
   * Returns null for unknown or revoked tokens.
   */
  getWebContentsIdForToken(token: string): number | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    return record.projectViewWebContentsId;
  }

  /**
   * Looks up the renderer `ActionContext` snapshot bound to a help-session
   * bearer at provision time. The MCP server uses this at handshake to pin
   * every tool dispatch to the worktree/terminal the user had focused when
   * the assistant launched, so a focus shift during the model's turn can't
   * silently retarget the action (#8317). Returns null for unknown, revoked,
   * or context-less tokens — the dispatch then falls back to live context,
   * matching pre-#8317 behaviour.
   */
  getActionContextForToken(token: string): ActionContext | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    return record.actionContext ?? null;
  }

  /**
   * Looks up the public help-session id minted at provision for a bearer
   * token. The MCP server resolves this at handshake to join its own
   * per-connection transport session id back to the help session the
   * renderer knows about (`helpPanelStore.sessionId`), so audit records and
   * turn-id lookups correlate with what the assistant panel displays.
   * Returns null for unknown or revoked tokens.
   */
  getSessionIdForToken(token: string): string | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    return record.sessionId;
  }

  /**
   * The terminal an unrevoked help session is bound to, or null. The MCP
   * server reads this when a terminal notice is asked for, so the pane it is
   * typed into is the PTY serving the session at the time of asking.
   */
  getTerminalIdForSession(sessionId: string): string | null {
    if (!sessionId) return null;
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    return this.terminalBySessionId.get(sessionId) ?? null;
  }

  /**
   * The unrevoked help sessions pinned to a view, with the terminal each is
   * bound to, so whoever is about to revoke them can say which PTYs that kill
   * reaches. Ids only: the bearer stays here.
   */
  helpSessionRefsForWebContentsId(
    webContentsId: number
  ): Array<{ helpSessionId: string; terminalId: string | null; slot: number }> {
    return [...this.sessionsById.values()]
      .filter((record) => record.projectViewWebContentsId === webContentsId && !record.revoked)
      .map((record) => ({
        helpSessionId: record.sessionId,
        terminalId: this.terminalBySessionId.get(record.sessionId) ?? null,
        slot: record.slot,
      }));
  }

  /**
   * Renderer-safe sibling of `getActionContextForToken`, keyed on the public
   * `sessionId` (persisted in `helpPanelStore`) instead of the bearer token.
   * The HelpPanel footer uses this to surface the pinned worktree/terminal
   * binding to the user (#8772) without the token ever crossing the IPC
   * bridge. Returns null for unknown, revoked, or context-less sessions.
   */
  getActionContextForSessionId(sessionId: string): ActionContext | null {
    if (!sessionId) return null;
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    return record.actionContext ?? null;
  }

  /**
   * Session-id keyed sibling of `getWebContentsIdForToken`. Lets the
   * sessionId-facing IPC handlers (#8772) reject reads from a window other
   * than the one that minted the session, mirroring the per-window pin from
   * #7002 without exposing the bearer token. Returns null for unknown or
   * revoked sessions.
   */
  getWebContentsIdForSessionId(sessionId: string): number | null {
    if (!sessionId) return null;
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    // No view minted it, so no view may read it as its own.
    if (record.projectViewWebContentsId === NO_VIEW_HANDLE) return null;
    return record.projectViewWebContentsId;
  }

  /**
   * The project of a live help bearer running with no view (#13511), whose
   * tool calls the host runs itself; null for any other bearer. Read at
   * handshake beside `getWebContentsIdForToken`, which answers
   * `NO_VIEW_HANDLE` for the same bearer.
   */
  getViewlessProjectForToken(token: string): string | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked || record.projectViewWebContentsId !== NO_VIEW_HANDLE) {
      return null;
    }
    // The global assistant (#14159) takes the host's route too, so it can list
    // tools; its id names no registered project, so every call is refused as
    // NO_FRONTEND_ATTACHED rather than run in whichever project is active.
    return record.projectId;
  }

  /**
   * Inverse of `terminalBySessionId` for the assistant-turn audit. Returns
   * the help-session id currently bound to a given terminal id, or null
   * when the terminal is not (or no longer) a help-session terminal. Linear
   * scan is intentional: the map is bounded by simultaneously active help
   * sessions per project and stays small in practice.
   */
  getSessionIdForTerminal(terminalId: string): string | null {
    if (!terminalId) return null;
    for (const [sessionId, tid] of this.terminalBySessionId.entries()) {
      if (tid === terminalId) return sessionId;
    }
    return null;
  }

  /**
   * Provisions the per-project session directory for the Daintree Assistant
   * under userData/help-sessions/<projectPathHash>/ — `<projectPathHash>.<agent
   * key>/` for any agent but Claude. The dir is reused across launches so
   * Claude Code's per-folder workspace-trust prompt only fires once per
   * project; the .mcp.json bearer is rotated on every provision.
   *
   * One directory serves every lane of the project on that agent, except for
   * Antigravity, whose lanes each get one. On every call:
   *   1. Copy the bundled assistant/ template into the dir (overwrites — picks up
   *      bundled-asset updates without losing the trust acceptance).
   *   2. Write this lane's MCP wiring: for Claude, a per-lane `--mcp-config`
   *      file under `.lanes/` carrying the fresh literal bearer, with the
   *      shared `.mcp.json` left empty; for Copilot, the shared `.mcp.json`
   *      with an env placeholder; nothing on disk for Codex; for Antigravity,
   *      the lane's `.agents/mcp_config.json` with its literal bearer and a
   *      `--settings` file trusting the folder.
   *   3. Overlay .claude/settings.json with current `helpAssistant` settings.
   *   4. Stamp meta.json with the project identity for GC.
   */
  async provisionSession(input: ProvisionInput): Promise<ProvisionResult | null> {
    if (this.disposed) return null;
    this.validateProvisionInput(input);

    const helpFolder = getHelpFolderPath();
    if (!helpFolder) {
      console.warn(
        "[HelpSessionService] Bundled assistant template unavailable — cannot provision"
      );
      return null;
    }

    // Lock on the LANE ITSELF — `(projectId, slot)` — because that is the
    // identity the single-backend invariant is stated in. A path-derived key
    // would not serialize two callers that spell the same project differently
    // (`/work/p` vs `/work/p/`): they would hash apart, both run
    // `displacePriorSessions` before either registered its record, and both
    // end up live in one lane. Different lanes and different projects still
    // provision in parallel here; the shared session DIRECTORY they write into
    // is serialized separately, inside `doProvision`.
    const pathHash = projectPathHash(input.projectPath);
    return this.withLaneLock(assistantSlotKey(input.projectId, input.slot ?? 0), () =>
      this.doProvision(input, helpFolder, pathHash)
    );
  }

  /**
   * Run `fn` holding the lane's provision lock. Adoption takes the same lock
   * as provisioning (#13360), so a view taking a running assistant over and a
   * launch that would displace it can never interleave.
   */
  private async withLaneLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.provisionLocks.get(lockKey);
    let resolveLock!: () => void;
    const next = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    // Keep the CHAINED promise, which is what actually lands in the map — the
    // cleanup below compares against it to decide whether this call is still
    // the tail of the queue. Comparing against `next` never matched, so the
    // entry was never dropped and the map grew for the life of the process.
    const tail = (previous ?? Promise.resolve()).then(() => next);
    this.provisionLocks.set(lockKey, tail);
    if (previous) await previous;

    try {
      return await fn();
    } finally {
      resolveLock();
      // Drop the lock entry once it resolves so the map doesn't grow without
      // bound. Anyone awaiting `previous` already has the resolved promise.
      if (this.provisionLocks.get(lockKey) === tail) {
        this.provisionLocks.delete(lockKey);
      }
    }
  }

  private async doProvision(
    input: ProvisionInput,
    helpFolder: string,
    pathHash: string
  ): Promise<ProvisionResult | null> {
    const settings = this.readSettings();
    // Every help agent — the Daintree Assistant included — provisions at the
    // tool set the user configured. Agent identity never widens the MCP
    // surface: `core` is the default, `full` is an explicit user choice, and
    // anything outside `full` needs a human-approved scoped grant or is off MCP
    // entirely. An identity override here would make the Settings selector lie
    // about the surface it hands out (#11907). What each tier permits is locked in
    // `mcp-server/__tests__/tierAuth.test.ts`.
    const tier: HelpAssistantTier = settings.tier;
    const slot = input.slot ?? 0;
    const sessionId = randomUUID();
    const token = randomBytes(SESSION_TOKEN_BYTES).toString("hex");
    const sessionsRoot = this.getSessionsRoot();
    // One directory per (PROJECT, AGENT), shared by every lane on that agent.
    // Claude's workspace-trust and `.mcp.json` approval prompts are both per
    // folder, so this is what makes them fire once per project rather than
    // once per lane. Anything a lane must not share — its MCP bearer — lives in
    // a per-lane file below. Lanes on another agent get their own directory,
    // because the files here are agent-shaped: the user-content mirror retires
    // whatever the current agent doesn't use, a non-Claude provision strips the
    // Claude hooks, and Claude empties the `.mcp.json` Copilot reads. An agent
    // with no per-lane file to put its bearer in gets a directory per lane.
    const sessionDirName = agentSessionDirName(pathHash, input.agentId, slot);
    const sessionPath = path.join(sessionsRoot, sessionDirName);

    if (settings.daintreeControl) {
      try {
        await this.ensureMcpServerReady();
      } catch (err) {
        // Surface as a typed error the renderer can display verbatim. The
        // alternative (silently writing a `.mcp.json` without the daintree
        // entry and launching anyway) is exactly the silent-degrade path
        // the user observed and asked us to fix.
        const reason = formatErrorMessage(err, "in-process MCP server isn't ready");
        await this.recordMcpNotReady(sessionId, reason);
        throw new HelpSessionError(
          "MCP_SERVER_NOT_STARTED",
          `Daintree Assistant needs the in-process MCP server, but it isn't ready: ${reason}`
        );
      }
    }

    // A lane main is resuming (#16753, #16763) is the resume's until it
    // settles: a view's launch that missed it at adoption would otherwise start
    // a fresh conversation over the one being resumed. The resume itself is
    // admitted only while its claim holds, so a discard meanwhile refuses it.
    const slotKey = assistantSlotKey(input.projectId, slot);
    const resuming =
      input.resumeClaimId !== undefined &&
      this.claimsBySlotKey.get(slotKey)?.claimId === input.resumeClaimId;
    if (input.resumeClaimId !== undefined ? !resuming : this.resumingSlotKeys.has(slotKey)) {
      throw new HelpSessionError(
        "LANE_OCCUPIED",
        `Assistant ${slot + 1} of this project is being resumed; try again in a moment.`
      );
    }

    // Checked inside the lane lock, so nothing can take the lane between this
    // and the provision below.
    if (input.vacantOnly) {
      const occupant = this.laneOccupant(input.projectId, slot);
      if (occupant && this.lostControlUnspawned(occupant)) {
        this.endLaunchFromMain(occupant);
      } else if (occupant) {
        throw new HelpSessionError(
          "LANE_OCCUPIED",
          `Assistant ${slot + 1} of this project is already in use; it was left running.`
        );
      }
    }

    if (input.expectKept && this.pendingHibernationStore) {
      // A run still being captured can publish its conversation after this
      // check, so the lane isn't free to start over until that settles.
      if (this.pendingCapturesBySlotKey.has(slotKey)) {
        throw new HelpSessionError(
          "LANE_OCCUPIED",
          `Assistant ${slot + 1} of this project is still stopping; try again in a moment.`
        );
      }
      const kept = this.pendingHibernationStore.get(slotKey);
      if (
        kept &&
        (kept.agentId !== input.expectKept.agentId ||
          kept.agentSessionId !== input.expectKept.agentSessionId)
      ) {
        throw new HelpSessionError(
          "LANE_KEPT",
          `Assistant ${slot + 1} of this project keeps a newer conversation now; it was left for resuming.`
        );
      }
    }

    if (input.refuseKept && this.laneKeepsConversation(slotKey)) {
      throw new HelpSessionError(
        "LANE_KEPT",
        `Assistant ${slot + 1} of this project keeps a stopped conversation; it was left for resuming.`
      );
    }

    // Single-backend invariant (#7509): displace any prior unrevoked record
    // for this LANE BEFORE writing a fresh `.mcp.json`. The bearer is
    // marked revoked first so any in-flight MCP call from the orphan 401s
    // before the kill IPC reaches the PTY host. Runs inside `provisionLocks`
    // (per lane directory), so concurrent provisions for the same lane see
    // this as an atomic step. The renderer still calls `revokeHelpSession`
    // from its cooperative cleanup paths — this enforcement is defense-in-depth
    // for when those paths drop the kill or never fire (crash, project
    // switch, hibernate race).
    this.displacePriorSessions(input.projectId, slot, resuming ? input.resumeClaimId : undefined);

    // Gathered before taking the directory lock so a slow git call, or a wait
    // for plugins to start, doesn't serialize sibling lanes behind it. Neither
    // throws. Plugin knowledge describes plugin tools, which reach the
    // Assistant through Daintree's MCP server, so with that off there is none.
    // The launch hands them over in the agent's own `launchMcp` dialect, so an
    // agent without one (Antigravity) is never given them, nor their knowledge.
    const { mcpServerService } = await this.loadMcpServerModule();
    const takesPluginTools =
      getEffectiveAgentConfig(input.agentId)?.capabilities?.launchMcp !== undefined;
    const [projectFacts, pluginKnowledge, hostInventory] = await Promise.all([
      this.readProjectFacts(input.projectId, input.projectPath),
      agentSupportsAssistantContent(input.agentId) &&
      takesPluginTools &&
      mcpServerService.isEnabled()
        ? resolveAssistantPluginKnowledge({
            projectId: input.projectId,
            projectPath: input.projectPath,
          })
        : Promise.resolve([]),
      // Only the global assistant starts knowing every host and project (#14547).
      input.global === true
        ? import("./mcp-server/hostControlTools.js")
            .then((m) => m.readHostInventory())
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const ownLockKey = assistantSlotKey(input.projectId, slot);
    const prepared = await this.sessionFiles.prepare({
      helpFolder,
      sessionsRoot,
      sessionDirName,
      sessionPath,
      projectId: input.projectId,
      projectPath: input.projectPath,
      agentId: input.agentId,
      slot,
      global: input.global === true,
      sessionId,
      token,
      tier,
      settings,
      runCheckpointKey: runCheckpointKeyFor(input.projectId),
      confirmations: () =>
        settings.daintreeControl
          ? resolveAssistantConfirmationPolicy(
              settings.daintreeConfirmations,
              settings.daintreeConfirmationsExcept,
              resolveAssistantAgentSkip(input.agentId, store.get("agentSettings")).skips
            )
          : ASKS_FOR_EVERYTHING,
      projectFacts,
      pluginKnowledge,
      hostInventory,
      // Another live lane of this project may still be pointing at an older
      // sidecar; it is only safe to retire old ones when none is.
      // A sibling mid-provision counts too: it may already have published
      // its pointer and not yet registered its record. Project-wide rather
      // than per directory: a lane on another agent's directory only delays
      // the retirement here, which is the safe direction to be wrong in.
      siblingLaneLive: () =>
        [...this.sessionsByToken.values()].some(
          (record) =>
            !record.revoked && record.projectId === input.projectId && record.slot !== slot
        ) ||
        [...this.provisionLocks.keys()].some(
          (key) => key !== ownLockKey && key.startsWith(`${input.projectId}\u0000`)
        ),
      mcpPort: () => this.getMcpPort(settings.daintreeControl),
    });
    const {
      scratchPath,
      runCheckpointPath,
      port,
      laneMcpConfigPath,
      codexLaunchArgs,
      copilotLaunchArgs,
      claudeLaunchArgs,
      antigravityLaunchArgs,
    } = prepared;
    for (const warning of prepared.warnings) {
      console.warn("[HelpSessionService] Assistant folder:", warning);
    }

    const now = Date.now();
    const record: HelpSessionRecord = {
      sessionId,
      token,
      windowId: input.windowId,
      projectViewWebContentsId: input.projectViewWebContentsId,
      projectId: input.projectId,
      slot,
      projectPath: input.projectPath,
      sessionPath,
      agentId: input.agentId,
      tier,
      bypassPermissions: settings.bypassPermissions,
      createdAt: now,
      revoked: false,
      actionContext: input.actionContext,
      ...(resuming ? { resumingLane: true as const, heldClaimId: input.resumeClaimId } : {}),
      ...(input.viewDrives && !input.startedBy ? { viewDrives: input.viewDrives } : {}),
      ...(input.startedBy
        ? {
            startedBy: { ...input.startedBy },
            outlivesView: true as const,
            // Born with no view: the first view of its project takes it over.
            detachedAt: now,
            panelOpenAtDetach: false,
          }
        : {}),
      ...(input.global ? { outlivesView: true as const } : {}),
      ...(input.global && input.switchingTo ? { switchingTo: { ...input.switchingTo } } : {}),
      codexLaunchArgs,
      copilotLaunchArgs,
      laneMcpConfigPath,
      claudeLaunchArgs,
      antigravityLaunchArgs,
      userMcpServerNames: prepared.userMcpServerNames,
      scratchPath,
      runCheckpointPath,
    };

    await this.sessionFiles.writeSessionMeta(sessionPath, {
      projectId: input.projectId,
      projectPath: input.projectPath,
      lastUsedAt: now,
    });

    this.sessionsByToken.set(token, record);
    this.sessionsById.set(sessionId, record);

    if (settings.daintreeControl && port) {
      try {
        if (input.agentId === "claude") {
          // Claude Code reads SSE at /sse with a literal bearer baked into
          // its lane's `--mcp-config` file. Both probes warm the same
          // in-memory MCP token map, so neither leaks across agents. The
          // global assistant lists only the host tools (#14483).
          await probeMcpSseServer(
            port,
            token,
            input.global ? { readinessTool: GLOBAL_ASSISTANT_READINESS_TOOL } : undefined
          );
        } else {
          // Everyone else speaks Streamable HTTP at /mcp. Codex reads the
          // bearer from `DAINTREE_MCP_TOKEN` PTY env via
          // `bearer_token_env_var`, Copilot through `$DAINTREE_MCP_TOKEN`
          // substitution in its `.mcp.json`, and Antigravity from the literal
          // bearer in its lane's `.agents/mcp_config.json`.
          await probeMcpServer(port, token);
          // The CLI hasn't started, so every transport on this bearer is a
          // probe's. One whose own cleanup failed would never idle out
          // (#18517) and, being the oldest, would be taken for the Assistant's
          // when a grant is issued or its status read.
          try {
            this.onMcpSessionRepinnedFn?.(token);
          } catch (err) {
            console.warn("[HelpSessionService] Closing the readiness probe's MCP failed:", err);
          }
        }
      } catch (err) {
        record.revoked = true;
        this.sessionsByToken.delete(token);
        this.dropSessionRecord(record);
        // The probe connects with this bearer, so a session may already be
        // bound to its ownership principal (#12993). Revoke it with the token.
        try {
          this.onMcpSessionRevokedFn?.(token, sessionId);
        } catch (teardownErr) {
          console.warn(
            "[HelpSessionService] MCP session teardown after failed probe failed:",
            sessionId,
            teardownErr
          );
        }
        this.emitSessionEnded(record, "probe-failed");
        if (input.agentId === "claude" || input.agentId === "copilot") {
          await this.sessionFiles.stripStaleDaintreeMcpEntry(sessionPath);
          // The lane file was written moments ago with the bearer the probe just
          // proved dead; a failed provision must not leave it behind.
          await this.sessionFiles.removeLaneMcpConfig(laneMcpConfigPath);
        }
        if (input.agentId === "antigravity") {
          await this.sessionFiles.stripAntigravityDaintreeEntry(sessionPath, token);
        }
        const reason = formatErrorMessage(err, "assistant MCP session isn't ready");
        await this.recordMcpNotReady(sessionId, reason);
        throw new HelpSessionError(
          "MCP_PROBE_FAILED",
          `Daintree Assistant minted an MCP session, but the assistant bearer was not ready: ${reason}`
        );
      }
    }

    const mcpUrl = this.buildMcpUrl(input.agentId, settings.daintreeControl, port);
    if (mcpUrl !== null) mcpServerService.expectHelpTools(sessionId);
    return { sessionId, sessionPath, token, tier, mcpUrl, windowId: input.windowId };
  }

  private buildMcpUrl(
    agentId: string,
    daintreeControl: boolean,
    port: number | null
  ): string | null {
    if (!daintreeControl || !port) return null;
    // Claude reads SSE at /sse; everyone else speaks Streamable HTTP at /mcp.
    if (agentId === "claude") return `http://127.0.0.1:${port}/sse`;
    return `http://127.0.0.1:${port}/mcp`;
  }

  /**
   * Returns the cached `-c` flags that wire MCP servers for a Codex help
   * session. lifecycle.ts appends them to the spawn command after the help
   * token validates. Returns null for unknown / revoked tokens or non-Codex
   * sessions, so the spawn handler never injects flags for the wrong agent.
   */
  getCodexLaunchArgs(token: string): string[] | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    if (record.agentId !== "codex") return null;
    return record.codexLaunchArgs ?? [];
  }

  /**
   * Returns the cached CLI flags for a Copilot help session. lifecycle.ts
   * appends them to the spawn command after the help token validates.
   * Returns null for unknown / revoked tokens or non-Copilot sessions, so
   * the spawn handler never injects flags for the wrong agent.
   */
  getCopilotLaunchArgs(token: string): string[] | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    if (record.agentId !== "copilot") return null;
    return record.copilotLaunchArgs ?? [];
  }

  /**
   * Returns the cached `--settings` flag for an Antigravity help session,
   * naming the lane's session-only settings file (folder trust and the
   * Daintree MCP allow rules). Same null contract as the Codex and Copilot
   * getters: unknown, revoked or another agent's token answers null.
   */
  getAntigravityLaunchArgs(token: string): string[] | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    if (record.agentId !== "antigravity") return null;
    return record.antigravityLaunchArgs ?? [];
  }

  /**
   * What a launch needs to hand a live session the plugin servers the user let
   * the project's Assistant use: its project, and every server name it already
   * has — Daintree's own and its assistant folder's — so none is merged into
   * one of those. Null for an unknown, revoked or ending session.
   */
  getPluginLaunchContext(
    token: string
  ): { projectId: string; projectPath: string; serverNamesInUse: ReadonlySet<string> } | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked || record.ending) return null;
    return {
      projectId: record.projectId,
      projectPath: record.projectPath,
      serverNamesInUse: new Set([...RESERVED_PLUGIN_SERVER_KEYS, ...record.userMcpServerNames]),
    };
  }

  /**
   * The lane a terminal serves, as its plugin tool calls are reported to its
   * panel: the session, the view showing it now, and its tool set. Null when
   * the terminal serves no live lane.
   */
  getAssistantPluginLane(
    terminalId: string
  ): { helpSessionId: string; webContentsId: number; tier: HelpAssistantTier } | null {
    const sessionId = this.getSessionIdForTerminal(terminalId);
    if (sessionId === null) return null;
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    return {
      helpSessionId: record.sessionId,
      webContentsId: record.projectViewWebContentsId,
      tier: record.tier,
    };
  }

  /**
   * Revoke the plugin grants a lane's PTY was launched with. They are keyed by
   * its terminal id and go when the PTY exits anyway, but a session that ends
   * must not wait on that: a capture keeps the PTY up while the agent flushes,
   * and a kill can be lost.
   */
  private revokeLanePluginGrants(terminalId: string | undefined): void {
    if (terminalId) pluginMcpGrantRegistry.revokeTerminal(terminalId);
  }

  /** The project a live session was provisioned for; null for an unknown or revoked one. */
  getSessionProjectId(sessionId: string): string | null {
    const record = this.sessionsById.get(sessionId);
    return record && !record.revoked ? record.projectId : null;
  }

  /**
   * The assistant slot a live session was provisioned for; null for an
   * unknown, revoked or ending one. Says nothing about whether it still holds
   * that slot — `getRunningLaneSession` answers that.
   */
  getSessionLane(sessionId: string): { projectId: string; slot: number } | null {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked || record.ending) return null;
    return { projectId: record.projectId, slot: record.slot };
  }

  /**
   * The lane whose conversation `conversationOwnershipId` is (#18407): the one
   * a live session runs or its lane's pointer can resume, else a lane's
   * previous one it can pick back, which it holds only until the lane leaves
   * it behind. Null when no lane keeps it where it could run again.
   */
  laneOfConversation(
    conversationOwnershipId: string
  ): { projectId: string; slot: number; previous: boolean } | null {
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.ending) continue;
      if (record.conversationOwnershipId === conversationOwnershipId) {
        return { projectId: record.projectId, slot: record.slot, previous: false };
      }
    }
    const pointed = this.pendingHibernationStore?.slotKeyOfConversation(conversationOwnershipId);
    const current = pointed != null ? laneOfSlotKey(pointed) : null;
    if (current !== null) return { ...current, previous: false };
    for (const [slotKey, previous] of this.previousConversationBySlotKey) {
      // With no resume id the lane can never pick it back (`laneConversationFor`).
      if (previous.conversationOwnershipId !== conversationOwnershipId) continue;
      if (previous.agentSessionId === "") continue;
      const lane = laneOfSlotKey(slotKey);
      if (lane !== null) return { ...lane, previous: true };
    }
    return null;
  }

  /** Whether the lane pointers this launch loaded could resume the conversation (#16845, #18407). */
  resumableAtBoot(conversationOwnershipId: string): boolean {
    return (
      this.pendingHibernationStore?.loadedConversationOwnershipIds().has(conversationOwnershipId) ??
      false
    );
  }

  /** A session's record goes; a schedule's run it was started for is remembered (#16169). */
  private dropSessionRecord(record: HelpSessionRecord): void {
    this.sessionsById.delete(record.sessionId);
    if (record.startedBy?.kind !== "schedule") return;
    const { scheduleId, runId } = record.startedBy;
    this.scheduledRunBySession.delete(record.sessionId);
    this.scheduledRunBySession.set(record.sessionId, { scheduleId, runId });
    if (this.scheduledRunBySession.size > SCHEDULED_RUN_SESSIONS_KEPT) {
      this.scheduledRunBySession.delete(this.scheduledRunBySession.keys().next().value as string);
    }
  }

  /**
   * The run a session was started for by a schedule on this machine (#16169),
   * or null; answered after the session ends too, for what it did meanwhile.
   * Says nothing about whether the session may still act: ask its lane.
   */
  getScheduledRunOf(sessionId: string): { scheduleId: string; runId: string } | null {
    // A live session answers from its own record, so the bounded memory of
    // ended ones never costs a running one its run.
    const startedBy = this.sessionsById.get(sessionId)?.startedBy;
    if (startedBy?.kind === "schedule") {
      return { scheduleId: startedBy.scheduleId, runId: startedBy.runId };
    }
    const run = this.scheduledRunBySession.get(sessionId);
    return run ? { ...run } : null;
  }

  /**
   * The agent a session was provisioned for. Still answered while the session
   * is ending: its bearer works until revocation, and a call made then must not
   * fall back to some other agent's skip setting (#14141).
   */
  getSessionAgent(sessionId: string): string | null {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    return record.agentId;
  }

  /**
   * Invalidates the in-memory bearer for this session. The on-disk dir is
   * intentionally preserved across launches so the user's one-time Claude
   * Code workspace-trust acceptance for this project carries over to the
   * next assistant open — but this lane's `--mcp-config` file is removed and
   * any literal bearer is stripped from the shared `.mcp.json`, so a `claude`
   * started outside the help-panel flow (e.g. a stray terminal `cd`-ed into
   * the session dir) can't keep authenticating against the now-revoked
   * record. The next provision writes a fresh lane file.
   *
   * Pass `{ captureHibernation: true }` for the eviction / window-close
   * paths: instead of a hard kill, the bound PTY is graceful-killed so the
   * agent flushes its resume ID, and a pending-hibernation entry is
   * persisted for the project. The next time the user opens the assistant
   * for that project, the renderer resumes the conversation. User-driven
   * revokes (renderer IPC) leave the option off so "+ New session" /
   * explicit close discards the transcript as the user intended.
   */
  revokeSession(
    sessionId: string,
    opts?: { captureHibernation?: boolean; rendererGone?: boolean }
  ): Promise<void> {
    if (!opts?.captureHibernation) return this.revokeSessionNow(sessionId, opts);
    const inFlight = this.captureRevokesInFlight.get(sessionId);
    if (inFlight) return inFlight;
    const run = this.revokeSessionNow(sessionId, opts).finally(() => {
      this.captureRevokesInFlight.delete(sessionId);
    });
    this.captureRevokesInFlight.set(sessionId, run);
    return run;
  }

  private async revokeSessionNow(
    sessionId: string,
    opts?: { captureHibernation?: boolean; rendererGone?: boolean }
  ): Promise<void> {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return;
    // An ended launch spends no claim, and its view's own release may never
    // come (it lost the drive lease, #14981).
    this.releaseLaunchClaim(record);
    // Before the capture await: the lane stops being reachable now, while the
    // bearer stays valid for the agent flushing its transcript.
    if (!record.ending) {
      record.ending = true;
      this.emitSessionEnded(record, "revoked");
    }

    const terminalId = this.terminalBySessionId.get(sessionId);
    const slotKey = assistantSlotKey(record.projectId, record.slot);
    // Before the capture too: flushing a transcript needs no plugin tools.
    this.revokeLanePluginGrants(terminalId);

    // Capture FIRST (while the session record is still valid for token
    // lookups by the agent process). gracefulKill resolves with the agent's
    // resume ID once the agent flushes its transcript and exits. If
    // gracefulKill rejects or returns null (PTY already gone, host crashed,
    // agent didn't write a session file), we silently fall through to the
    // existing kill path — eviction completes either way, just without a
    // resume entry. A best-effort capture is strictly an improvement over
    // the previous behaviour of always losing the conversation.
    let capturedAgentSessionId: string | null = null;
    // Whether THIS call claimed the lane's capture below. `revoked` is only set
    // after the gracefulKill await, so a concurrent revoke of the same session —
    // the renderer's no-capture `handleTerminalPanelMissing` path, which now
    // races us whenever the project view outlives the kill (project sleep and
    // close+kill both keep it alive) — passes the guard at the top and reaches
    // the finalize block below. Without this flag it would release OUR ownership
    // and the real resume id would be dropped for the placeholder, which for a
    // lane with no known id is the empty sentinel that resumes nothing.
    let ownsCapture = false;
    // When the renderer that owned the panel is gone (crash, eviction), the
    // open state is frozen at capture time: a crash-reloaded renderer mounts
    // with the panel closed and reports that during the gracefulKill await
    // (#12954), which would cost the user the reopen they were owed. A live
    // renderer (project sleep/close) can close the panel deliberately while
    // we wait, so that path keeps reading it afterwards (#10815).
    let panelOpenAtCapture = false;
    // A switch not yet written (#18169) left the lane pointing where it did:
    // capturing its run now would write over that before the switch was confirmed.
    if (
      opts?.captureHibernation &&
      terminalId &&
      this.ptyClient &&
      record.switchingTo === undefined
    ) {
      // #9639: write a placeholder resume entry SYNCHRONOUSLY (memory-first
      // via `set`) before the gracefulKill round-trip. The eviction path that
      // calls us is fire-and-forget, so a project switch-back can load the new
      // renderer view and call `takePendingHibernation` before gracefulKill
      // resolves. Without the placeholder it gets null and starts a *fresh*
      // assistant session — the visible "restart" this issue is about. It
      // carries the id the lane already knows (#13205); only a lane that never
      // learned one (a fresh Codex launch) gets the empty sentinel. Once
      // gracefulKill returns we overwrite it with the agent's real resume ID.
      if (this.pendingHibernationStore) {
        this.pendingCapturesBySlotKey.set(slotKey, sessionId);
        ownsCapture = true;
        panelOpenAtCapture = this.panelOpenByProjectId.get(record.projectId) === true;
        void this.pendingHibernationStore
          .set(slotKey, {
            agentId: record.agentId,
            agentSessionId: record.agentSessionId ?? "",
            cwd: record.sessionPath,
            capturedAt: this.captureDateFor(record, slotKey),
            panelWasOpen: panelOpenAtCapture,
            ...ownershipOf(record),
            ...launchChoiceOf(record),
          })
          .catch((err) => {
            console.warn(
              "[HelpSessionService] Failed to persist pending hibernation placeholder:",
              record.projectId,
              err
            );
          });
      }
      try {
        capturedAgentSessionId = await this.ptyClient.gracefulKill(terminalId);
      } catch (err) {
        console.warn(
          "[HelpSessionService] gracefulKill during capture-revoke failed:",
          terminalId,
          err
        );
      }
    }

    // A launch that bound to this session while the capture ran got plugin
    // grants of its own; the session ends here either way.
    this.revokeLanePluginGrants(this.terminalBySessionId.get(sessionId));

    // Race guard: a same-project re-provision can call `displacePriorSessions`
    // during the `gracefulKill` await above, which marks our record revoked
    // and lets a fresh session take over the project's active slot. Detect
    // here BEFORE we re-mark revoked / clear maps — if we lost the race, the
    // post-await cleanup below skips the active-slot manipulation and we
    // skip the pending-hibernation write so the captured (old) resume ID
    // doesn't shadow the just-started fresh launch.
    const displacedDuringCapture = record.revoked;

    record.revoked = true;
    this.dropSessionRecord(record);
    this.sessionsByToken.delete(record.token);

    // Single-backend invariant (#7509): kill the bound PTY now so the orphan
    // can't keep dispatching MCP calls under the just-revoked bearer. Guard
    // against clobbering a sibling session that took over the project's
    // active-terminal slot before this revoke ran. Skip the hard kill if
    // we already gracefulKilled — same lifecycle endpoint, just avoids the
    // duplicate "kill an unknown terminal" warning in the PTY host log.
    if (terminalId) {
      this.terminalBySessionId.delete(sessionId);
      // If displaced, the new provision already cleared the active slot (and
      // may have set it to a new terminal id) — never touch it here.
      if (!displacedDuringCapture && this.activeHelpTerminalBySlotKey.get(slotKey) === terminalId) {
        this.activeHelpTerminalBySlotKey.delete(slotKey);
      }
      if (!capturedAgentSessionId) {
        this.killTerminal(terminalId, "help-session-revoked");
      }
    }

    // Eagerly tear down the live MCP session(s) bound to this bearer (#9151).
    // Without this the MCP session keeps its tier, grants, and renderer pin
    // until the client closes it: an Assistant's session has no idle reaper
    // (#18517). Fires unconditionally (the MCP session is live regardless of
    // whether we captured a hibernation resume ID); a no-op when the agent
    // never reached the MCP server.
    try {
      this.onMcpSessionRevokedFn?.(record.token, record.sessionId);
    } catch (err) {
      console.warn(
        "[HelpSessionService] MCP session teardown during revoke failed:",
        sessionId,
        err
      );
    }

    // #9639: finalize the placeholder written before gracefulKill. Only act if
    // we still own the capture — a same-lane re-provision that ran
    // `displacePriorSessions` during the await clears our ownership, so the old
    // resume ID can't shadow the fresh session that took the lane. When we
    // still own it: overwrite with the real resume ID if gracefulKill yielded
    // one, otherwise leave the placeholder — which carries whatever id the lane
    // already knew (#13205). Then release ownership.
    if (
      ownsCapture &&
      this.pendingHibernationStore &&
      this.pendingCapturesBySlotKey.get(slotKey) === sessionId
    ) {
      if (capturedAgentSessionId) {
        const panelWasOpen = opts?.rendererGone
          ? panelOpenAtCapture
          : this.panelOpenByProjectId.get(record.projectId) === true;
        const captured = {
          agentId: record.agentId,
          agentSessionId: capturedAgentSessionId,
          cwd: record.sessionPath,
          // The id a resume was launched with comes back before its CLI has
          // opened anything, so it confirms nothing (#18358).
          capturedAt:
            capturedAgentSessionId === record.agentSessionId
              ? this.captureDateFor(record, slotKey)
              : Date.now(),
          panelWasOpen,
          ...launchChoiceOf(record),
          ...this.ownershipAfterCapture(slotKey, {
            agentId: record.agentId,
            agentSessionId: record.agentSessionId ?? "",
            conversationOwnershipId: record.conversationOwnershipId,
            captured: capturedAgentSessionId,
          }),
        };
        // A global session's quit capture names its conversation (#18177).
        void (
          this.confirmQuitRun(slotKey)
            ? this.pendingHibernationStore.set(slotKey, captured, true)
            : this.pendingHibernationStore.set(slotKey, captured)
        ).catch((err) => {
          console.warn(
            "[HelpSessionService] Failed to persist pending hibernation:",
            record.projectId,
            err
          );
        });
      }
      this.pendingCapturesBySlotKey.delete(slotKey);
    }

    // Claude's literal session bearer lives in this lane's own `--mcp-config`
    // file: remove it, so nothing on disk names a route that no longer
    // answers. The shared `.mcp.json` is also stripped for both Claude and
    // Copilot (Copilot references it with `$DAINTREE_MCP_TOKEN` substitution,
    // and a pre-shared-directory install may still have a literal Claude
    // bearer in it) so a stray agent started outside the help-panel flow in
    // that cwd can't keep talking to the revoked route. Codex stores nothing
    // on disk (uses `-c` flags), so no file work is needed.
    if (record.agentId === "claude") {
      await this.sessionFiles.removeLaneMcpConfig(record.laneMcpConfigPath);
    }
    if (record.agentId === "claude" || record.agentId === "copilot") {
      await this.sessionFiles.stripStaleDaintreeMcpEntry(record.sessionPath);
    }
    // Antigravity's literal bearer sits in its lane's `.agents/mcp_config.json`.
    // Only this session's own bearer is removed: a same-lane re-provision may
    // already have written its successor's there.
    if (record.agentId === "antigravity") {
      await this.sessionFiles.stripAntigravityDaintreeEntry(record.sessionPath, record.token);
    }
  }

  /**
   * Non-consuming read of the eviction-captured resume entry for a project.
   * Unlike `takePendingHibernation`, this does NOT clear the entry or touch
   * the in-flight capture owner — it's a pure lookup so the renderer's idle
   * empty state can decide whether to offer a "Resume assistant" affordance
   * before the user commits to a launch. The actual resume still goes through
   * `takePendingHibernation` (atomic take) inside the launch flow.
   */
  peekPendingHibernation(
    projectId: string,
    slot: number,
    options?: { isTerminalLive?: (terminalId: string) => boolean; viewHandle?: number }
  ): {
    agentId: string;
    agentSessionId: string;
    cwd: string;
    panelWasOpen: boolean;
    live?: boolean;
    terminalId?: string;
  } | null {
    // A remote view asking about a lane whose assistant outlived its last view
    // (#13360) is told it is running, ahead of any conversation pointer: what
    // it offers then is to show that process, not to resume a transcript.
    if (options?.isTerminalLive) {
      // Taken over for this very view by its host when the view came back
      // (`adoptableSlots`), before its panel showed it: still the running
      // process to show, not a transcript to resume.
      const detached =
        this.findDetachedLane(projectId, slot, options.isTerminalLive) ??
        this.findLaneHeldFor(projectId, slot, options.viewHandle, options.isTerminalLive);
      if (detached) {
        const terminalId = this.terminalBySessionId.get(detached.sessionId);
        return {
          agentId: detached.agentId,
          agentSessionId: detached.agentSessionId ?? "",
          cwd: detached.sessionPath,
          panelWasOpen: detached.panelOpenAtDetach === true,
          live: true,
          ...(terminalId ? { terminalId } : {}),
        };
      }
    }
    if (!this.pendingHibernationStore) return null;
    const entry = this.pendingHibernationStore.get(assistantSlotKey(projectId, slot));
    if (!entry) return null;
    return {
      agentId: entry.agentId,
      agentSessionId: entry.agentSessionId,
      cwd: entry.cwd,
      // In-memory-only flag; disk-loaded prior-session entries lack it →
      // false, so app restart never auto-resumes (#10815).
      panelWasOpen: entry.panelWasOpen === true,
    };
  }

  /**
   * Claims the lane's pending conversation entry for a resume. Called by the
   * renderer at launch time to seed `helpPanelStore.hibernateSessions` from
   * the pointer main holds for the lane.
   *
   * The claim is the single-winner gate that stops two views from resuming
   * (and so displacing) the same lane at once (#10819), but it no longer
   * deletes anything (#13205): the entry stays on disk for as long as the
   * conversation lives, so a resume interrupted by a crash or a quit is still
   * recoverable on the next boot. Only an explicit discard
   * (`discardConversation`) or a fresh launch into the lane replaces it.
   *
   * A claim held by another view refuses the take. The owner itself may take
   * again — a crash-reloaded renderer keeps its webContents id, and its old
   * launch can never release. `ownerWebContentsId` is supplied by the IPC
   * layer from its context, never by the renderer.
   */
  async takePendingHibernation(
    projectId: string,
    slot: number,
    ownerWebContentsId?: number,
    forToken?: string
  ): Promise<{
    agentId: string;
    agentSessionId: string;
    cwd: string;
    claimId: string;
  } | null> {
    if (!this.pendingHibernationStore) return null;
    const slotKey = assistantSlotKey(projectId, slot);
    // An empty placeholder whose capture is still in flight (a Codex lane —
    // its id only exists once gracefulKill scrapes it) is not resumable yet,
    // and recovery is by exact id only. Wait for the capture to write the real
    // id rather than handing out a placeholder that can only start fresh.
    const capturingSession = this.pendingCapturesBySlotKey.get(slotKey);
    if (capturingSession && this.pendingHibernationStore.get(slotKey)?.agentSessionId === "") {
      await this.captureRevokesInFlight.get(capturingSession)?.catch(() => undefined);
    }
    const entry = this.pendingHibernationStore.get(slotKey);
    if (!entry) return null;
    const owner = ownerWebContentsId ?? null;
    // Taken for a launch the view already provisioned (#14981): tied to that
    // launch, so main lets the claim go with it, and refused when that launch
    // has ended, since no one would then spend or release it.
    let forLaunch: HelpSessionRecord | undefined;
    if (forToken !== undefined) {
      forLaunch = this.sessionsByToken.get(forToken);
      if (
        !forLaunch ||
        forLaunch.revoked ||
        forLaunch.ending ||
        forLaunch.projectId !== projectId ||
        forLaunch.slot !== slot ||
        forLaunch.projectViewWebContentsId !== owner ||
        this.terminalBySessionId.has(forLaunch.sessionId)
      ) {
        return null;
      }
    }
    const held = this.claimsBySlotKey.get(slotKey);
    if (held && held.ownerWebContentsId !== owner) {
      // Held for another view's launch that lost control of the project
      // before it spawned: that view can't spend or release it any more.
      const holder = [...this.sessionsById.values()].find(
        (record) => record.heldClaimId === held.claimId && this.lostControlUnspawned(record)
      );
      if (!holder) return null;
      this.endLaunchFromMain(holder);
    }
    // #10048: invalidate the in-flight capture owner so the post-gracefulKill
    // finalize block can't overwrite the entry the renderer just claimed with
    // the already-killed agent's resume ID. Mirrors displacePriorSessions.
    this.pendingCapturesBySlotKey.delete(slotKey);
    const claimId = randomUUID();
    this.claimsBySlotKey.set(slotKey, { claimId, ownerWebContentsId: owner });
    if (forLaunch) forLaunch.heldClaimId = claimId;
    return {
      agentId: entry.agentId,
      agentSessionId: entry.agentSessionId,
      cwd: entry.cwd,
      claimId,
    };
  }

  /**
   * Releases a claim a caller took via `takePendingHibernation` but did not
   * end up using (#11477) — a launch superseded by a StrictMode remount, the
   * stall watchdog, or a provisioning failure. The entry itself never left
   * the store, so releasing is all a put-back has to do.
   *
   * A compare-and-swap on the specific take: only the view that took it,
   * quoting the id it was handed, can release it, so a duplicate or late
   * release can't free a claim a later take now holds. Returns whether the
   * lane still has an entry to resume.
   */
  async restorePendingHibernation(
    projectId: string,
    slot: number,
    claimId: string,
    ownerWebContentsId?: number
  ): Promise<boolean> {
    if (!this.pendingHibernationStore) return false;
    const slotKey = assistantSlotKey(projectId, slot);
    const held = this.claimsBySlotKey.get(slotKey);
    if (!held || held.claimId !== claimId) return false;
    // A view lets go of only its own claim: since a view may release after
    // losing the drive lease (#14981), never one main's own launch holds.
    if (ownerWebContentsId !== undefined && held.ownerWebContentsId !== ownerWebContentsId) {
      return false;
    }
    this.claimsBySlotKey.delete(slotKey);
    return this.pendingHibernationStore.get(slotKey) !== null;
  }

  /**
   * The preset whose launcher the conversation this session's launch reopens
   * ran through (#18595), `null` when it ran through none, or `undefined` when
   * the lane's pointer names another conversation or a new one is starting. A
   * resume is launched on today's default preset or on none, and through
   * anything else it could reach another backend.
   */
  keptLauncherPresetFor(
    token: string,
    agentSessionId: string | undefined
  ): string | null | undefined {
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked || !agentSessionId) return undefined;
    const kept = this.pendingHibernationStore?.get(assistantSlotKey(record.projectId, record.slot));
    if (kept?.agentId !== record.agentId || kept.agentSessionId !== agentSessionId) {
      // Its lane has moved on, or it ran in another: its own record says (#18600).
      const ranOn = this.conversationLaunchPreset(record.agentId, agentSessionId);
      return ranOn && ranOn !== "forgotten" ? (ranOn.launcherPresetId ?? null) : undefined;
    }
    return kept.agentLauncherPresetId ?? null;
  }

  /** What a conversation ran on (#18600); undefined for one from before that was kept. */
  conversationLaunchPreset(agentId: string, agentSessionId: string): KeptConversationPreset {
    return this.pendingHibernationStore?.conversationPreset(agentId, agentSessionId);
  }

  /** The launch a view's session was provisioned for, or null when the token isn't that project's. */
  launchOfToken(token: string, projectId: string): { agentId: string } | null {
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked || record.projectId !== projectId) return null;
    return { agentId: record.agentId };
  }

  /** Hold the session's spawn to what its launch was settled on (#18600). */
  holdLaunchToPreset(token: string, settled: SettledLaunchPreset): void {
    const record = this.sessionsByToken.get(token);
    if (record) record.settledPreset = settled;
  }

  /**
   * Whether the session may spawn on this preset and account (#18600): a
   * conversation only on what it ran on, whether or not its view asked (one
   * from before presets were kept doesn't), and a settled launch only on that.
   * Such a view can't say where its preset is defined, so only the id is held.
   */
  allowsLaunchPreset(
    token: string,
    launch: {
      presetId?: string;
      accountId?: string;
      source?: AgentPresetSource;
      /** The conversation the spawn reopens; absent for one that starts its own. */
      reopens?: string;
    }
  ): boolean {
    const record = this.sessionsByToken.get(token);
    if (!record) return true;
    const kept = launch.reopens
      ? this.conversationLaunchPreset(record.agentId, launch.reopens)
      : undefined;
    if (kept === "forgotten") return false;
    const held: Partial<ConversationLaunchPreset> | undefined = kept ?? record.settledPreset;
    if (!held) return true;
    return (
      (held.presetId === undefined || held.presetId === (launch.presetId ?? null)) &&
      (held.accountId === undefined || held.accountId === (launch.accountId ?? null)) &&
      (!held.source || !launch.source || held.source === launch.source)
    );
  }

  /** A spawn from a view that can't say where its preset is defined keeps what is known of it. */
  private withKnownSource(
    record: HelpSessionRecord,
    agentSessionId: string | undefined,
    launched: ConversationLaunchPreset
  ): ConversationLaunchPreset {
    if (launched.source || launched.presetId === null) return launched;
    const kept = agentSessionId
      ? this.conversationLaunchPreset(record.agentId, agentSessionId)
      : undefined;
    const known = [kept === "forgotten" ? undefined : kept, record.settledPreset].find(
      (held) => held?.presetId === launched.presetId && held.source
    );
    return known?.source ? { ...launched, source: known.source } : launched;
  }

  /** The launcher preset a restart of a session's own terminal goes back through, which carries no token. */
  launcherPresetOfTerminal(terminalId: string): string | undefined {
    return [...this.sessionsById.values()].find(
      (session) =>
        !session.revoked && this.terminalBySessionId.get(session.sessionId) === terminalId
    )?.agentLauncherPresetId;
  }

  /**
   * Records the conversation a freshly spawned assistant PTY is running as its
   * lane's durable pointer (#13205), so the lane survives an app quit or a
   * main-process crash — neither of which runs a capture. Called by the spawn
   * handler once the PTY is launched, with the id the launch assigned
   * (Claude's `--session-id`) or reopened (a resume). A launch with no id yet
   * (a fresh Codex session, whose id only shows up at exit) still records the
   * lane, with the empty sentinel, replacing whatever conversation the lane
   * pointed at before — a fresh launch is the user starting over.
   *
   * Agents with no resume support have nothing to point at and are skipped.
   */
  recordLaneLaunchForToken(
    token: string,
    agentSessionId?: string,
    options?: {
      freshConversation?: true;
      forkedConversation?: true;
      spawnRefused?: true;
      agentLauncherPresetId?: string;
      launchPreset?: ConversationLaunchPreset;
    }
  ): Promise<void> {
    if (!token || !this.pendingHibernationStore) return Promise.resolve();
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return Promise.resolve();
    record.agentLauncherPresetId = options?.agentLauncherPresetId;
    // A view reopens a conversation from before presets were kept without the
    // one it ran on, so what this spawn runs on isn't what it belongs to.
    record.launchPreset =
      agentSessionId !== undefined && record.settledPreset?.unrecorded === agentSessionId
        ? undefined
        : options?.launchPreset && {
            ...this.withKnownSource(record, agentSessionId, options.launchPreset),
            ...(options.agentLauncherPresetId && {
              launcherPresetId: options.agentLauncherPresetId,
            }),
          };
    if (!getEffectiveAgentConfig(record.agentId)?.resume) return Promise.resolve();
    const slotKey = assistantSlotKey(record.projectId, record.slot);
    // The global assistant's switch to an earlier conversation (#18169) is
    // written only once its spawn is confirmed (`confirmLaneSwitch`): a spawn
    // refused after this point must leave the lane, and its work, as it was.
    if (
      options?.freshConversation === undefined &&
      options?.forkedConversation === undefined &&
      agentSessionId !== undefined &&
      record.switchingTo?.agentSessionId === agentSessionId
    ) {
      record.agentSessionId = agentSessionId;
      record.switchStaged = true;
      return Promise.resolve();
    }
    // A spawn that ran something other than the switch asked for is an
    // ordinary launch from here on.
    delete record.switchingTo;
    // Read before the launch touches the lane: a reopen, or a fork, of exactly
    // what the pointer names keeps its date until the run is seen working
    // (#18358), so a spawn that never ran refreshes nothing.
    const kept = this.pendingHibernationStore.get(slotKey);
    const heldCapturedAt =
      kept !== null &&
      options?.freshConversation === undefined &&
      agentSessionId !== undefined &&
      agentSessionId !== "" &&
      kept.agentId === record.agentId &&
      kept.agentSessionId === agentSessionId &&
      kept.cwd === record.sessionPath
        ? kept.capturedAt
        : undefined;
    // A fork runs a conversation its id names nothing of: what it launches is
    // its bearer's alone, and the one it forked from stays the lane's previous.
    const conversationOwnershipId =
      options?.forkedConversation === true
        ? this.parkLaneConversation(slotKey)
        : this.laneConversationFor(
            slotKey,
            record.agentId,
            agentSessionId ?? "",
            options?.freshConversation === true
          );
    return this.commitLaneLaunch(
      record,
      slotKey,
      agentSessionId ?? "",
      conversationOwnershipId,
      heldCapturedAt !== undefined
        ? {
            ...options,
            heldCapturedAt,
            ...(kept?.panelWasOpen !== undefined ? { heldPanelWasOpen: kept.panelWasOpen } : {}),
          }
        : kept === null
          ? { ...options, intoVacantLane: true }
          : options
    );
  }

  /**
   * Write the conversation `record`'s spawn runs as its lane's pointer, with the
   * ownership id it was given, and bind that id to the session.
   */
  private commitLaneLaunch(
    record: HelpSessionRecord,
    slotKey: string,
    agentSessionId: string,
    conversationOwnershipId: string | undefined,
    options?: {
      forkedConversation?: true;
      spawnRefused?: true;
      heldCapturedAt?: number;
      heldPanelWasOpen?: boolean;
      intoVacantLane?: true;
    }
  ): Promise<void> {
    const store = this.pendingHibernationStore;
    if (!store) return Promise.resolve();
    record.agentSessionId = agentSessionId || undefined;
    record.conversationOwnershipId = conversationOwnershipId;
    if (options?.heldCapturedAt !== undefined) record.resumeUnconfirmed = true;
    else delete record.resumeUnconfirmed;
    this.bumpLaneRevision(slotKey);
    // The launch that held the claim has spent it.
    this.claimsBySlotKey.delete(slotKey);
    const entry = {
      agentId: record.agentId,
      agentSessionId,
      cwd: record.sessionPath,
      capturedAt: options?.heldCapturedAt ?? Date.now(),
      ...(conversationOwnershipId !== undefined ? { conversationOwnershipId } : {}),
      ...launchChoiceOf(record),
      // An unconfirmed reopen leaves the entry as it was, the cold-return flag included.
      ...(options?.heldPanelWasOpen !== undefined
        ? { panelWasOpen: options.heldPanelWasOpen }
        : {}),
    };
    // The lane's run (#18177): none for a spawn the PTY client refused, which
    // never ran, and a fork's is never confirmed. A kept lane's is marked in
    // the same write as its pointer.
    const terminalId =
      options?.spawnRefused === true ? undefined : this.terminalBySessionId.get(record.sessionId);
    const forked = options?.forkedConversation === true;
    if (terminalId === undefined) this.laneRuns.delete(slotKey);
    else this.laneRuns.set(slotKey, { terminalId, confirmed: !forked, confirmable: !forked });
    const written = store.isKeptRunning(slotKey)
      ? store.set(slotKey, entry, this.laneRuns.get(slotKey)?.confirmed === true)
      : store.set(slotKey, entry);
    if (options?.intoVacantLane === true) {
      this.vacantLaneLaunches.set(slotKey, {
        sessionId: record.sessionId,
        terminalId: this.terminalBySessionId.get(record.sessionId),
        entry,
        revision: this.laneRevisionBySlotKey.get(slotKey) ?? 0,
      });
    } else {
      this.vacantLaneLaunches.delete(slotKey);
    }
    if (conversationOwnershipId !== undefined) {
      try {
        this.conversationOwnership?.bind(record.sessionId, conversationOwnershipId);
      } catch (err) {
        console.warn("[HelpSessionService] Binding a conversation's ownership failed:", err);
      }
    }
    return written;
  }

  /**
   * Give back the lane a launch took while it kept nothing, once its spawn is
   * proven never to have run (#18497): an id-less pointer would otherwise
   * strand the slot as kept, though no conversation or work came of it. Only
   * while the pointer is still the one its launch wrote and no other session
   * runs in the lane, so a takeover, a capture or a resume claim keeps it. The
   * session itself may already be revoked. Resolves whether the lane was freed.
   */
  releaseUnstartedLane(sessionId: string): Promise<boolean> {
    const store = this.pendingHibernationStore;
    const slotKey = [...this.vacantLaneLaunches].find(
      ([, launch]) => launch.sessionId === sessionId
    )?.[0];
    if (!store || slotKey === undefined) return Promise.resolve(false);
    return this.withLaneLock(slotKey, async () => {
      const launch = this.vacantLaneLaunches.get(slotKey);
      const record = this.sessionsById.get(sessionId);
      const occupant = [...this.sessionsByToken.values()].find(
        (other) => !other.revoked && assistantSlotKey(other.projectId, other.slot) === slotKey
      );
      if (
        launch?.sessionId !== sessionId ||
        (occupant !== undefined && occupant.sessionId !== sessionId) ||
        store.get(slotKey) !== launch.entry ||
        (this.laneRevisionBySlotKey.get(slotKey) ?? 0) !== launch.revision ||
        this.claimsBySlotKey.has(slotKey) ||
        this.resumingSlotKeys.has(slotKey) ||
        this.pendingCapturesBySlotKey.has(slotKey)
      ) {
        return false;
      }
      this.vacantLaneLaunches.delete(slotKey);
      this.bumpLaneRevision(slotKey);
      if (
        launch.terminalId !== undefined &&
        this.laneRuns.get(slotKey)?.terminalId === launch.terminalId
      ) {
        this.laneRuns.delete(slotKey);
      }
      if (record) {
        record.agentSessionId = undefined;
        record.conversationOwnershipId = undefined;
      }
      if (launch.entry.conversationOwnershipId !== undefined) {
        this.forgetConversationOwnership(launch.entry.conversationOwnershipId);
      }
      await store.clear(slotKey, { keepRunningChoice: true });
      return true;
    });
  }

  /**
   * Write the global assistant's switch to an earlier conversation (#18169),
   * once its spawn is confirmed: the conversation becomes the lane's pointer
   * and takes the work the seat held. A session revoked meanwhile, or one
   * whose spawn reopened something else, writes nothing.
   */
  confirmLaneSwitch(sessionId: string): Promise<void> {
    const record = this.sessionsById.get(sessionId);
    const switchingTo = record?.switchingTo;
    if (!record || record.revoked || record.switchStaged !== true || !switchingTo) {
      return Promise.resolve();
    }
    delete record.switchStaged;
    delete record.switchingTo;
    const slotKey = assistantSlotKey(record.projectId, record.slot);
    return this.commitLaneLaunch(
      record,
      slotKey,
      switchingTo.agentSessionId,
      this.laneConversationTakingWork(slotKey, record.agentId, switchingTo)
    );
  }

  /**
   * A resumed run was seen working (#18358): the viewless launcher found it at
   * its prompt, or input reached its agent. Its pointer takes today's date,
   * while it still names the conversation the run reopened. Once per run.
   */
  confirmLaneResume(sessionId: string): Promise<void> {
    const record = this.sessionsById.get(sessionId);
    const store = this.pendingHibernationStore;
    if (!record || record.revoked || record.resumeUnconfirmed !== true) return Promise.resolve();
    delete record.resumeUnconfirmed;
    const slotKey = assistantSlotKey(record.projectId, record.slot);
    const entry = store?.get(slotKey);
    if (
      !store ||
      !entry ||
      entry.agentId !== record.agentId ||
      entry.agentSessionId !== record.agentSessionId ||
      entry.cwd !== record.sessionPath
    ) {
      return Promise.resolve();
    }
    // A run seen working has spent the cold-return the capture offered.
    const { panelWasOpen: _spent, ...confirmed } = entry;
    return store.set(slotKey, { ...confirmed, capturedAt: Date.now() });
  }

  /**
   * The date a capture placeholder carries: the pointer's own while the run is
   * a resume nothing has seen working (#18358), else now.
   */
  private captureDateFor(record: HelpSessionRecord, slotKey: string): number {
    const entry = this.pendingHibernationStore?.get(slotKey);
    return record.resumeUnconfirmed === true &&
      entry?.agentId === record.agentId &&
      entry.agentSessionId === (record.agentSessionId ?? "")
      ? entry.capturedAt
      : Date.now();
  }

  /** Whether a capture of the lane's run is still on its way to its pointer (#18169). */
  laneCaptureInFlight(projectId: string, slot: number): boolean {
    return this.pendingCapturesBySlotKey.has(assistantSlotKey(projectId, slot));
  }

  /**
   * The ownership id the lane's work is held under now (#18169): its live
   * run's, else its pointer's. Read before a switch stops the run, since the
   * capture may then file it under the conversation the run started on.
   */
  laneWorkOwnershipId(projectId: string, slot: number): string | undefined {
    return this.laneOwnershipId(projectId, slot);
  }

  /** Keep the conversation the lane points at as its previous one, giving the launch none. */
  private parkLaneConversation(slotKey: string): undefined {
    const entry = this.pendingHibernationStore?.get(slotKey) ?? null;
    if (entry?.conversationOwnershipId) {
      this.setPreviousConversation(slotKey, {
        agentId: entry.agentId,
        agentSessionId: entry.agentSessionId,
        conversationOwnershipId: entry.conversationOwnershipId,
      });
    }
    return undefined;
  }

  /**
   * The ownership id for the conversation a lane's spawn runs (#17919). Kept
   * only when the spawn reopens, by its exact id and on the same agent, the
   * conversation the lane points at, or the one it pointed at before; anything
   * else is a conversation of its own and gets a new id, so it inherits
   * nothing. An empty id proves nothing, and neither does a resume main turned
   * into a fresh start under the same id. Whatever the lane leaves behind
   * becomes its previous conversation, and the one before that is forgotten.
   */
  private laneConversationFor(
    slotKey: string,
    agentId: string,
    agentSessionId: string,
    fresh: boolean
  ): string {
    const entry = this.pendingHibernationStore?.get(slotKey) ?? null;
    const current: LaneConversation | undefined = entry?.conversationOwnershipId
      ? {
          agentId: entry.agentId,
          agentSessionId: entry.agentSessionId,
          conversationOwnershipId: entry.conversationOwnershipId,
        }
      : undefined;
    const previous = this.previousConversationBySlotKey.get(slotKey);
    const reopens = (kept: LaneConversation | undefined): kept is LaneConversation =>
      kept !== undefined &&
      !fresh &&
      agentSessionId !== "" &&
      kept.agentId === agentId &&
      kept.agentSessionId === agentSessionId;
    if (reopens(current)) return current.conversationOwnershipId;
    if (reopens(previous)) {
      this.setPreviousConversation(slotKey, current, previous.conversationOwnershipId);
      return previous.conversationOwnershipId;
    }
    // A pointer holding no conversation of its own leaves the previous one in place.
    if (current !== undefined) this.setPreviousConversation(slotKey, current);
    return randomUUID();
  }

  /**
   * The ownership id for an earlier conversation the global assistant switched
   * to (#18169): the one the seat's work was held under, so what it launched
   * comes with it, as a handover between sessions moves it (#18149). The
   * conversation the pointer held becomes the previous one: under its own id
   * when that isn't the work (the run moved to it inside the CLI, #17919),
   * else under the id the incoming conversation held as the previous one, or
   * a new one holding nothing. With no work known, the ordinary rules apply.
   */
  private laneConversationTakingWork(
    slotKey: string,
    agentId: string,
    { agentSessionId, work }: LaneConversationSwitch
  ): string {
    const entry = this.pendingHibernationStore?.get(slotKey) ?? null;
    if (!entry || work === undefined) {
      return this.laneConversationFor(slotKey, agentId, agentSessionId, false);
    }
    const previous = this.previousConversationBySlotKey.get(slotKey);
    const incoming = (conversation: { agentId: string; agentSessionId: string } | undefined) =>
      conversation !== undefined &&
      conversation.agentId === agentId &&
      conversation.agentSessionId === agentSessionId;
    const held = entry.conversationOwnershipId;
    const own = held !== undefined && held !== work ? held : undefined;
    if (incoming(entry)) {
      // The run moved to it inside the CLI: the conversation that launched the
      // work keeps no claim to it, and takes the id this one held, if any.
      if (previous !== undefined && previous.conversationOwnershipId === work) {
        this.setPreviousConversation(
          slotKey,
          { ...previous, conversationOwnershipId: own ?? randomUUID() },
          work
        );
      }
      return work;
    }
    const theirs =
      previous !== undefined && incoming(previous) ? previous.conversationOwnershipId : undefined;
    this.setPreviousConversation(
      slotKey,
      {
        agentId: entry.agentId,
        agentSessionId: entry.agentSessionId,
        conversationOwnershipId: own ?? theirs ?? randomUUID(),
      },
      work
    );
    return work;
  }

  /**
   * Make `conversation` the lane's previous one, forgetting the one it
   * replaces unless that is `keeping`, the conversation the lane now runs.
   */
  private setPreviousConversation(
    slotKey: string,
    conversation: LaneConversation | undefined,
    keeping?: string
  ): void {
    const replaced = this.previousConversationBySlotKey.get(slotKey);
    if (conversation !== undefined) this.previousConversationBySlotKey.set(slotKey, conversation);
    else this.previousConversationBySlotKey.delete(slotKey);
    if (
      replaced !== undefined &&
      replaced.conversationOwnershipId !== keeping &&
      replaced.conversationOwnershipId !== conversation?.conversationOwnershipId
    ) {
      this.forgetConversationOwnership(replaced.conversationOwnershipId);
    }
  }

  private forgetConversationOwnership(conversationOwnershipId: string): void {
    try {
      this.conversationOwnership?.forget(conversationOwnershipId);
    } catch (err) {
      console.warn("[HelpSessionService] Forgetting a conversation's ownership failed:", err);
    }
  }

  /**
   * Which lane each live assistant PTY serves, with the pointer its lane held,
   * frozen before shutdown's graceful kill (#13205). The kill makes the
   * renderer revoke each exited lane, so by the time the captures come back the
   * live bindings are gone; this snapshot is what routes them.
   */
  snapshotLaneTerminals(): Map<string, AssistantLaneSnapshot> {
    const lanes = new Map<string, AssistantLaneSnapshot>();
    if (!this.pendingHibernationStore) return lanes;
    for (const [sessionId, terminalId] of this.terminalBySessionId.entries()) {
      const record = this.sessionsById.get(sessionId);
      // A switch not yet written (#18169) leaves the lane where it pointed.
      if (!record || record.revoked || record.switchingTo !== undefined) continue;
      const slotKey = assistantSlotKey(record.projectId, record.slot);
      if (this.activeHelpTerminalBySlotKey.get(slotKey) !== terminalId) continue;
      const entry = this.pendingHibernationStore.get(slotKey);
      if (!entry || entry.agentId !== record.agentId) continue;
      lanes.set(terminalId, {
        slotKey,
        agentSessionId: entry.agentSessionId,
        revision: this.laneRevisionBySlotKey.get(slotKey) ?? 0,
      });
    }
    return lanes;
  }

  /**
   * Stores an id shutdown's graceful kill captured for an assistant PTY
   * (#13205). Shutdown already captures every terminal; routing the
   * assistant's result here instead of dropping it is what keeps a Codex lane —
   * no id until it exits — resumable after a quit. Only applies while the lane
   * still points where it did at the snapshot, so an explicit discard or a
   * newer launch during the kill wins.
   */
  noteQuitCapture(lane: AssistantLaneSnapshot, agentSessionId: string): Promise<void> {
    if (!agentSessionId || !this.pendingHibernationStore) return Promise.resolve();
    const entry = this.pendingHibernationStore.get(lane.slotKey);
    if (!entry) return Promise.resolve();
    const revision = this.laneRevisionBySlotKey.get(lane.slotKey) ?? 0;
    // An id noted live between the snapshot and the kill is the same run's, and
    // the farewell is the later word on where that run ended (#18552).
    const live = this.liveCaptureBySlotKey.get(lane.slotKey);
    const filledSince =
      lane.agentSessionId === "" &&
      live?.revision === revision &&
      live.agentSessionId === entry.agentSessionId;
    if (
      (entry.agentSessionId !== lane.agentSessionId && !filledSince) ||
      revision !== lane.revision
    ) {
      return Promise.resolve();
    }
    // The capture names the conversation a kept lane's quit run is on (#18177).
    const running = this.confirmQuitRun(lane.slotKey);
    if (entry.agentSessionId === agentSessionId) {
      return running
        ? this.pendingHibernationStore.setRunning({ [lane.slotKey]: true })
        : Promise.resolve();
    }
    const { conversationOwnershipId, ...rest } = entry;
    const captured = {
      ...rest,
      agentSessionId,
      capturedAt: Date.now(),
      ...this.ownershipAfterCapture(lane.slotKey, {
        agentId: entry.agentId,
        agentSessionId: entry.agentSessionId,
        conversationOwnershipId,
        captured: agentSessionId,
      }),
    };
    return running
      ? this.pendingHibernationStore.set(lane.slotKey, captured, true)
      : this.pendingHibernationStore.set(lane.slotKey, captured);
  }

  /**
   * The lane a running assistant's conversation could still be recorded for
   * (#18552): one whose launch named no id, so its pointer resumes nothing
   * until one turns up. Null for any other terminal.
   */
  laneAwaitingSessionId(terminalId: string): AssistantLaneSnapshot | null {
    const store = this.pendingHibernationStore;
    if (!store) return null;
    for (const [sessionId, bound] of this.terminalBySessionId) {
      if (bound !== terminalId) continue;
      const record = this.sessionsById.get(sessionId);
      if (!record || record.revoked || record.ending || record.switchingTo !== undefined) continue;
      const slotKey = assistantSlotKey(record.projectId, record.slot);
      if (this.activeHelpTerminalBySlotKey.get(slotKey) !== terminalId) continue;
      if (this.pendingCapturesBySlotKey.has(slotKey)) continue;
      const entry = store.get(slotKey);
      if (!entry || entry.agentId !== record.agentId) continue;
      if (entry.agentSessionId !== "" || record.agentSessionId !== undefined) continue;
      return {
        slotKey,
        agentSessionId: "",
        revision: this.laneRevisionBySlotKey.get(slotKey) ?? 0,
      };
    }
    return null;
  }

  /**
   * Record the conversation a running assistant was seen in (#18552), so a
   * crash or a quit whose capture fails can still resume it. Fills an absent id
   * and nothing else, for the same run of the same lane `lane` was read from;
   * the quit's own capture still replaces it after a `/new`. Resolves whether
   * the lane took it; a write that fails is the store's to try again.
   */
  async noteLiveCapture(
    terminalId: string,
    lane: AssistantLaneSnapshot,
    agentSessionId: string
  ): Promise<boolean> {
    const store = this.pendingHibernationStore;
    const current = this.laneAwaitingSessionId(terminalId);
    if (!store || !agentSessionId || !current) return false;
    if (current.slotKey !== lane.slotKey || current.revision !== lane.revision) return false;
    const entry = store.get(lane.slotKey);
    const record = [...this.sessionsById.values()].find(
      (session) =>
        !session.revoked && this.terminalBySessionId.get(session.sessionId) === terminalId
    );
    if (!entry || !record) return false;
    record.agentSessionId = agentSessionId;
    this.liveCaptureBySlotKey.set(lane.slotKey, { revision: lane.revision, agentSessionId });
    await store.set(lane.slotKey, {
      ...entry,
      agentSessionId,
      capturedAt: Date.now(),
    });
    return true;
  }

  /**
   * The ownership id a capture's pointer write carries (#17919). A first id
   * for a conversation the lane knew none for is that conversation's. One the
   * run moved to from a conversation it knew (`/clear`, `/new`, `/resume`
   * inside the CLI) is another conversation: it starts with none, and what the
   * run launched stays the first's, kept as the lane's previous conversation.
   */
  private ownershipAfterCapture(
    slotKey: string,
    known: {
      agentId: string;
      agentSessionId: string;
      conversationOwnershipId: string | undefined;
      captured: string;
    }
  ): { conversationOwnershipId?: string } {
    const { conversationOwnershipId } = known;
    if (conversationOwnershipId === undefined) return {};
    if (known.agentSessionId === "" || known.agentSessionId === known.captured) {
      return { conversationOwnershipId };
    }
    // Back to the conversation the lane ran before: that one is current again.
    const previous = this.previousConversationBySlotKey.get(slotKey);
    const back =
      previous !== undefined &&
      previous.agentId === known.agentId &&
      previous.agentSessionId === known.captured
        ? previous.conversationOwnershipId
        : undefined;
    this.setPreviousConversation(
      slotKey,
      { agentId: known.agentId, agentSessionId: known.agentSessionId, conversationOwnershipId },
      back
    );
    return back !== undefined ? { conversationOwnershipId: back } : {};
  }

  /** Whether the person chose to keep this lane running across restarts (#18177). */
  isLaneKeptRunning(projectId: string, slot: number): boolean {
    return this.pendingHibernationStore?.isKeptRunning(assistantSlotKey(projectId, slot)) ?? false;
  }

  /**
   * Keep a lane running across restarts, or stop keeping it (#18177). Turned
   * on while the lane runs a conversation its pointer is known to name, that
   * run is marked at once, so a crash right after brings it back; turned off,
   * the run carries on and nothing brings it back. Resolves whether the choice
   * reached disk; one that didn't isn't made.
   */
  async setLaneKeepRunning(projectId: string, slot: number, keep: boolean): Promise<boolean> {
    if (!(await this.whenPendingHibernationStoreWired())) return false;
    const store = this.pendingHibernationStore;
    if (!store) return false;
    const slotKey = assistantSlotKey(projectId, slot);
    const run = this.laneRuns.get(slotKey);
    const running =
      keep &&
      run !== undefined &&
      run.confirmed &&
      this.liveLaneTerminal(slotKey) === run.terminalId;
    return store.setKeepRunning(slotKey, keep, running);
  }

  /**
   * Whether a project lane kept running across restarts runs now (#18177):
   * closing the last window then has to quit before that window's views go,
   * or their teardown would end the run as if it had stopped.
   */
  hasLiveKeptProjectLane(): boolean {
    const store = this.pendingHibernationStore;
    if (!store) return false;
    for (const slotKey of this.laneRuns.keys()) {
      if (isGlobalAssistantId(projectIdFromSlotKey(slotKey))) continue;
      if (store.isKeptRunning(slotKey)) return true;
    }
    return false;
  }

  /**
   * Follow the PTY events that end a kept lane's run, or unsettle which
   * conversation it is on (#18177). Called as soon as the service and the PTY
   * client both exist, before a view can launch, and again later; once per client.
   */
  watchStandingRuns(pty: StandingRunEvents): void {
    if (this.standingRunsPty === pty) return;
    this.unwatchStandingRuns?.();
    const onExit = (terminalId: string) => this.noteStandingRunEnded(terminalId);
    // A refused spawn never ran, a quit under way or not; one refused because
    // the terminal already runs leaves that run be.
    const onSpawnResult = (
      terminalId: string,
      result: { success: boolean; error?: { code?: string } }
    ) => {
      if (result.success || result.error?.code === "TERMINAL_ALREADY_LIVE") return;
      this.noteStandingRunEnded(terminalId, { neverRan: true });
    };
    const onIncarnationLost = (fact: { terminalId: string }) => {
      this.noteStandingRunUnsettled(fact.terminalId);
      // The same launch is about to run again, as a CLI with no tools yet (#18553).
      for (const [sessionId, bound] of this.terminalBySessionId) {
        const record = bound === fact.terminalId ? this.sessionsById.get(sessionId) : undefined;
        if (record && !record.revoked) this.noteCliRestarting(record);
      }
    };
    pty.on("exit", onExit);
    pty.on("spawn-result", onSpawnResult);
    pty.on("incarnation-lost", onIncarnationLost);
    // The agent CLI quitting inside its shell ends the run as surely as the PTY going.
    const offAgentExit = events.on("agent:exited", ({ terminalId, exitKind }) => {
      if (exitKind === "subcommand") this.noteStandingRunEnded(terminalId);
    });
    // Input reaching a resumed agent shows its conversation in use (#18358).
    const offAgentInput = events.on("agent:state-changed", (change) => {
      if (change.state !== "working" || change.trigger !== "input") return;
      if (change.terminalClosing === true || !change.terminalId) return;
      this.noteLaneInput(change.terminalId);
    });
    this.standingRunsPty = pty;
    this.unwatchStandingRuns = () => {
      pty.off("exit", onExit);
      pty.off("spawn-result", onSpawnResult);
      pty.off("incarnation-lost", onIncarnationLost);
      offAgentExit();
      offAgentInput();
      this.standingRunsPty = null;
      this.unwatchStandingRuns = null;
    };
  }

  /** Input reached the agent in `terminalId`: a resumed run bound to it is confirmed (#18358). */
  noteLaneInput(terminalId: string): void {
    for (const [sessionId, bound] of this.terminalBySessionId) {
      if (bound !== terminalId) continue;
      if (this.sessionsById.get(sessionId)?.resumeUnconfirmed !== true) continue;
      void this.confirmLaneResume(sessionId).catch((err) => {
        console.warn("[HelpSessionService] Dating a resumed lane's pointer failed:", err);
      });
    }
  }

  /**
   * A lane's run ended (#18177): its PTY exited, its spawn was refused, or its
   * agent CLI quit. A kept lane is left down by the next launch, unless the
   * run is one an orderly quit is stopping.
   */
  noteStandingRunEnded(terminalId: string, options?: { neverRan?: true }): void {
    if (options?.neverRan !== true && this.quitHeldTerminals?.has(terminalId)) return;
    const ended: Record<string, boolean> = {};
    for (const [slotKey, run] of this.laneRuns) {
      if (run.terminalId !== terminalId) continue;
      this.laneRuns.delete(slotKey);
      ended[slotKey] = false;
    }
    this.writeStandingRuns(ended);
  }

  /**
   * The PTY host lost a lane's run and replays it (#18177): the replay may run
   * another conversation than the pointer names, so a kept lane isn't marked
   * until a capture says which, during a quit too.
   */
  noteStandingRunUnsettled(terminalId: string): void {
    const unsettled: Record<string, boolean> = {};
    for (const [slotKey, run] of this.laneRuns) {
      if (run.terminalId !== terminalId || !run.confirmed) continue;
      run.confirmed = false;
      unsettled[slotKey] = false;
    }
    this.writeStandingRuns(unsettled);
  }

  /**
   * Fixes, before shutdown's kill, which kept lanes the next launch brings
   * back (#18177): every run still followed, whose ends from here on are the
   * quit's, except one the pre-kill terminal snapshot saw `exited`, which is
   * unmarked.
   */
  holdStandingRunsForQuit(exited: ReadonlySet<string>): Promise<void> {
    const held = new Set<string>();
    const ended: Record<string, boolean> = {};
    for (const [slotKey, run] of this.laneRuns) {
      if (!exited.has(run.terminalId)) {
        held.add(run.terminalId);
        continue;
      }
      this.laneRuns.delete(slotKey);
      ended[slotKey] = false;
    }
    this.quitHeldTerminals = held;
    return this.pendingHibernationStore?.setRunning(ended) ?? Promise.resolve();
  }

  /** Confirms a lane's quit run once a capture names its conversation; whether it is marked. */
  private confirmQuitRun(slotKey: string): boolean {
    const run = this.laneRuns.get(slotKey);
    if (!run?.confirmable || !this.quitHeldTerminals?.has(run.terminalId)) return false;
    run.confirmed = true;
    return true;
  }

  /** The terminal a lane runs in now, while a session of it holds it. */
  private liveLaneTerminal(slotKey: string): string | null {
    const terminalId = this.activeHelpTerminalBySlotKey.get(slotKey);
    if (terminalId === undefined) return null;
    for (const [sessionId, bound] of this.terminalBySessionId) {
      const record = this.sessionsById.get(sessionId);
      if (bound === terminalId && record && !record.revoked) return terminalId;
    }
    return null;
  }

  private writeStandingRuns(running: Record<string, boolean>): void {
    if (Object.keys(running).length === 0) return;
    void this.pendingHibernationStore?.setRunning(running).catch((err: unknown) => {
      console.warn("[HelpSessionService] Saving a kept lane's run failed:", err);
    });
  }

  /**
   * Records which lanes a restart to install an update is leaving running
   * (#16753), after shutdown's captures have landed, so the next launch resumes
   * exactly those conversations. A lane counts only while it still points where
   * it did at the snapshot, at a conversation it can be resumed into by id: a
   * discard or relaunch during the kill, or a Codex lane whose id never came
   * back, is left to the ordinary restart rule (#10815).
   */
  recordLanesToResumeAtLaunch(lanes: Iterable<AssistantLaneSnapshot>): Promise<void> {
    const store = this.pendingHibernationStore;
    if (!store) return Promise.resolve();
    const resume: Record<string, string> = {};
    for (const lane of lanes) {
      if (isGlobalAssistantId(projectIdFromSlotKey(lane.slotKey))) continue;
      const entry = store.get(lane.slotKey);
      if (!entry?.agentSessionId) continue;
      if ((this.laneRevisionBySlotKey.get(lane.slotKey) ?? 0) !== lane.revision) continue;
      if (!getEffectiveAgentConfig(entry.agentId)?.resume) continue;
      resume[lane.slotKey] = entry.agentSessionId;
    }
    return store.recordResumeAtLaunch(resume);
  }

  /**
   * Claims a stopped lane's kept conversation for main to resume with no view
   * (#16753, #16763), the way a view's resume claims it, and marks the lane as
   * being resumed until `release` runs: a view's own launch stands down, and
   * only a provision quoting `claimId` is admitted. One resume at a time per
   * lane, whoever asks: a second main resume, or a lane a view is resuming, is
   * refused rather than handed the same claim. `release` hands an unspent
   * claim back; once the resumed spawn has spent it, it only lifts the mark.
   */
  async claimLaneResume(projectId: string, slot: number): Promise<LaneResumeClaim> {
    const slotKey = assistantSlotKey(projectId, slot);
    // Marked before the first await, so two calls can't both get past it.
    if (this.resumingSlotKeys.has(slotKey)) return { status: "resuming" };
    this.resumingSlotKeys.add(slotKey);
    let released = false;
    const release = async (claimId: string | null): Promise<void> => {
      if (released) return;
      released = true;
      try {
        if (claimId !== null) await this.restorePendingHibernation(projectId, slot, claimId);
      } finally {
        this.resumingSlotKeys.delete(slotKey);
      }
    };
    try {
      // Under the lane lock, so a provision already under way has registered
      // the session it would run before the lane is read as stopped.
      const outcome = await this.withLaneLock(slotKey, async (): Promise<LaneResumeClaim> => {
        if (this.laneOccupant(projectId, slot)) return { status: "occupied" };
        if (this.claimsBySlotKey.has(slotKey)) return { status: "resuming" };
        const claim = await this.takePendingHibernation(projectId, slot);
        if (!claim) return { status: "none" };
        return {
          status: "claimed",
          ...claim,
          holds: () => this.holdsPendingHibernationClaim(projectId, slot, claim.claimId),
          release: () => release(claim.claimId),
        };
      });
      if (outcome.status !== "claimed") await release(null);
      return outcome;
    } catch (err) {
      await release(null);
      throw err;
    }
  }

  /**
   * Every stopped lane of `projectId` keeping a conversation (#16763), with
   * what its pointer holds, in slot order. A lane an assistant runs in still
   * has its pointer, so callers leave running lanes out themselves.
   */
  listKeptLanes(projectId: string): KeptLane[] {
    const store = this.pendingHibernationStore;
    if (!projectId || !store) return [];
    return ASSISTANT_SLOTS.flatMap((slot) => {
      const entry = store.get(assistantSlotKey(projectId, slot));
      return entry
        ? [
            {
              slot,
              agentId: entry.agentId,
              agentSessionId: entry.agentSessionId,
              capturedAt: entry.capturedAt,
              revision: this.keptLaneRevision(projectId, slot),
            },
          ]
        : [];
    });
  }

  /** The lane's launch revision, which a forget quotes back to prove the lane unchanged (#18358). */
  keptLaneRevision(projectId: string, slot: number): number {
    return this.laneRevisionBySlotKey.get(assistantSlotKey(projectId, slot)) ?? 0;
  }

  /**
   * The project's stopped lanes keeping a conversation (#18358), for the person
   * to look over: no assistant runs or is starting in any of them. `busy` is a
   * lane being resumed or captured, which a forget refuses until it settles.
   */
  listStoppedKeptLanes(projectId: string): Array<KeptLane & { busy: boolean }> {
    return this.listKeptLanes(projectId)
      .filter((lane) => !this.laneOccupant(projectId, lane.slot))
      .map((lane) => {
        const slotKey = assistantSlotKey(projectId, lane.slot);
        const busy =
          this.claimsBySlotKey.has(slotKey) ||
          this.resumingSlotKeys.has(slotKey) ||
          this.pendingCapturesBySlotKey.has(slotKey);
        return { ...lane, busy };
      });
  }

  /** Whether a lane keeps a conversation, or a view has claimed it to resume, so a start mustn't take it. */
  private laneKeepsConversation(slotKey: string): boolean {
    return this.pendingHibernationStore?.get(slotKey) != null || this.claimsBySlotKey.has(slotKey);
  }

  /** The unrevoked session in the lane, running or still provisioned. */
  /**
   * Lets go of the lane claim a never-spawned launch held, when main ends that
   * launch itself: the view's own release needs the drive lease it may have
   * lost (#14981), and a claim left behind would refuse every later resume of
   * the lane until that view closed. Only that launch's own claim, matched by
   * id: a later one the same view took for another attempt stays.
   */
  private releaseLaunchClaim(record: HelpSessionRecord): void {
    if (record.heldClaimId === undefined) return;
    const slotKey = assistantSlotKey(record.projectId, record.slot);
    if (this.claimsBySlotKey.get(slotKey)?.claimId === record.heldClaimId) {
      this.claimsBySlotKey.delete(slotKey);
    }
  }

  /**
   * A view's launch that hasn't spawned and whose view no longer drives the
   * project (#14981). Its spawn would be refused, and its view's revoke and
   * claim release all need the lease it lost, so it holds its lane and claim
   * for nobody until the orphan sweep.
   */
  private lostControlUnspawned(record: HelpSessionRecord): boolean {
    if (record.revoked || record.ending || record.startedBy || record.outlivesView) return false;
    if (this.terminalBySessionId.has(record.sessionId)) return false;
    return record.viewDrives !== undefined && !record.viewDrives();
  }

  /** Ends a view's launch from main: its session, and the claim its view took. */
  private endLaunchFromMain(record: HelpSessionRecord): void {
    this.releaseLaunchClaim(record);
    void this.revokeSession(record.sessionId).catch((err: unknown) => {
      console.warn("[HelpSessionService] Ending a launch from main failed:", err);
    });
  }

  private laneOccupant(projectId: string, slot: number): HelpSessionRecord | undefined {
    return [...this.sessionsByToken.values()].find(
      (record) => !record.revoked && record.projectId === projectId && record.slot === slot
    );
  }

  /**
   * The last word on an assistant launch (#14981), taken as its spawn is
   * dispatched: the lookups before it await, and the project can change hands
   * meanwhile. A session that ended meanwhile (a discard or a displacement
   * revokes one not yet spawned) is refused as it stands. A view's launch is
   * refused when that view no longer drives the project (`stillDriving`),
   * which would leave an assistant running that it can no longer stop, since
   * its revoke, claim release and kill all need the lease; and an exact resume
   * (`exactAgentSessionId`) when the lane no longer points at that
   * conversation (another window discarded or replaced it), which would write
   * back a pointer that was cleared. For those two main ends the attempt
   * itself: its session is revoked and the claim its view took is let go,
   * freeing the lane for whoever acts on it next. Null for anything else,
   * which starts as before.
   */
  refuseStaleLaunch(
    token: string,
    exactAgentSessionId: string | undefined,
    stillDriving: (projectId: string) => boolean
  ): "session-ended" | "conversation-gone" | "driven-elsewhere" | null {
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked || record.ending) return "session-ended";
    // Main's own launches (the global assistant, its switches, a host start)
    // settle their spawns themselves.
    if (isGlobalAssistantId(record.projectId) || record.switchingTo || record.startedBy) {
      return null;
    }
    const store = this.pendingHibernationStore;
    const kept = store ? store.get(assistantSlotKey(record.projectId, record.slot)) : undefined;
    const refusal =
      store &&
      exactAgentSessionId !== undefined &&
      (kept?.agentId !== record.agentId || kept.agentSessionId !== exactAgentSessionId)
        ? ("conversation-gone" as const)
        : !stillDriving(record.projectId)
          ? ("driven-elsewhere" as const)
          : null;
    if (refusal === null) return null;
    this.endLaunchFromMain(record);
    return refusal;
  }

  /** Whether `claimId` still holds the lane's pointer; a discard drops it. */
  holdsPendingHibernationClaim(projectId: string, slot: number, claimId: string): boolean {
    return this.claimsBySlotKey.get(assistantSlotKey(projectId, slot))?.claimId === claimId;
  }

  private bumpLaneRevision(slotKey: string): void {
    this.laneRevisionBySlotKey.set(slotKey, (this.laneRevisionBySlotKey.get(slotKey) ?? 0) + 1);
  }

  /**
   * The lane chosen to coordinate `projectId`'s lanes (#18143), or null when
   * none was or the pointers aren't wired yet.
   */
  getLaneCoordinator(projectId: string): number | null {
    return this.pendingHibernationStore?.getCoordinator(projectId) ?? null;
  }

  /** Keep `slot` as the lane that coordinates, with nothing handed between lanes. */
  setLaneCoordinator(projectId: string, slot: number): Promise<void> {
    const store = this.pendingHibernationStore;
    if (!store || store.getCoordinator(projectId) === slot) return Promise.resolve();
    return store.commit({ coordinator: { projectId, slot } });
  }

  /**
   * Hand coordination of `projectId`'s lanes from lane `from` to lane `to`
   * (#18143). What `from` launched is held under its conversation's ownership
   * id on every host, so the id moves rather than the records: `to` takes it
   * and `from` takes the one `to` held, or a new one holding nothing. Each
   * conversation stays what it was; only whose work it holds changes. Both
   * lanes' pointers, every session record of each, and the choice are written
   * in one snapshot, so a crash keeps all of it or none.
   *
   * Everything but the write happens before this returns. Refused, with
   * nothing changed, when the pointers aren't wired or a launch holds `to`'s
   * pointer (`starting`): that launch could start `to` afresh and park the
   * work as a conversation it left. One holding `from`'s picks up whatever
   * `from` then points at. Refused too while `from` holds work and `to` has
   * neither a run nor a kept conversation to take it into (`unheld`), so the
   * work is never left with a lane that no longer coordinates.
   */
  handOverLaneCoordination(projectId: string, from: number, to: number): LaneHandover {
    const store = this.pendingHibernationStore;
    if (!store || from === to) return { refused: "starting" };
    const fromKey = assistantSlotKey(projectId, from);
    const toKey = assistantSlotKey(projectId, to);
    if (this.claimsBySlotKey.has(toKey)) return { refused: "starting" };
    const held = this.laneOwnershipId(projectId, from);
    const theirs = this.laneOwnershipId(projectId, to);
    const toRuns = this.liveLaneRecord(projectId, to);
    const coordinator = { projectId, slot: to };
    if (held === undefined) return { written: store.commit({ coordinator }) };
    if (theirs === undefined && toRuns === null && !store.get(toKey)) {
      return { refused: "unheld" };
    }
    const given = theirs ?? randomUUID();
    for (const record of this.sessionsById.values()) {
      if (record.projectId !== projectId) continue;
      if (record.slot === from && record.conversationOwnershipId === held) {
        record.conversationOwnershipId = given;
      } else if (
        record.slot === to &&
        (theirs !== undefined ? record.conversationOwnershipId === theirs : record === toRuns)
      ) {
        record.conversationOwnershipId = held;
      }
    }
    const entries: Record<string, PendingHelpHibernation> = {};
    const fromEntry = store.get(fromKey);
    if (fromEntry?.conversationOwnershipId === held) {
      entries[fromKey] = { ...fromEntry, conversationOwnershipId: given };
    }
    const toEntry = store.get(toKey);
    if (toEntry) entries[toKey] = { ...toEntry, conversationOwnershipId: held };
    return { written: store.commit({ entries, coordinator }) };
  }

  /** The ownership id a lane's work is held under now: its live run's, else its pointer's. */
  private laneOwnershipId(projectId: string, slot: number): string | undefined {
    return (
      this.liveLaneRecord(projectId, slot)?.conversationOwnershipId ??
      this.pendingHibernationStore?.get(assistantSlotKey(projectId, slot))?.conversationOwnershipId
    );
  }

  private liveLaneRecord(projectId: string, slot: number): HelpSessionRecord | null {
    const running = this.getRunningLaneSession(projectId, slot);
    return running ? (this.sessionsById.get(running.sessionId) ?? null) : null;
  }

  /**
   * The user explicitly discarded this lane's conversation — Stop, Restart
   * conversation, or closing its tab (#13205). The only path that clears a
   * lane's pointer: a CLI exit, a crash, or a quit all leave it in place so
   * the conversation stays recoverable. Also drops the lane's claim and any
   * in-flight capture ownership, so a late capture can't resurrect it.
   */
  async discardConversation(
    projectId: string,
    slot: number,
    options?: { keepRunningChoice?: boolean }
  ): Promise<void> {
    if (!projectId) return;
    // Starting over ends the lane's run whether or not a resume store is wired.
    for (const record of this.sessionsById.values()) {
      if (record.projectId === projectId && record.slot === slot && !record.revoked) {
        this.emitSessionEnded(record, "discarded");
      }
    }
    const slotKey = assistantSlotKey(projectId, slot);
    // A resume still on its way to its spawn (#16753, #16763) would bring the
    // discarded conversation back: its revoked bearer is refused at the spawn instead.
    if (this.resumingSlotKeys.has(slotKey)) {
      const unspawned = [...this.sessionsById.values()].filter(
        (record) =>
          record.projectId === projectId &&
          record.slot === slot &&
          !record.revoked &&
          record.resumingLane === true &&
          !this.terminalBySessionId.has(record.sessionId)
      );
      await Promise.all(unspawned.map((record) => this.revokeSession(record.sessionId)));
    }
    // Ended on purpose, even during a quit: nothing brings this run back (#18177).
    this.laneRuns.delete(slotKey);
    if (!this.pendingHibernationStore) return;
    this.pendingCapturesBySlotKey.delete(slotKey);
    this.claimsBySlotKey.delete(slotKey);
    this.bumpLaneRevision(slotKey);
    // Cleared, so nothing it launched is any conversation's to clean up (#17919).
    const forgotten = new Set<string>();
    const kept = this.pendingHibernationStore.get(slotKey)?.conversationOwnershipId;
    if (kept) forgotten.add(kept);
    const previous = this.previousConversationBySlotKey.get(slotKey);
    if (previous) forgotten.add(previous.conversationOwnershipId);
    this.previousConversationBySlotKey.delete(slotKey);
    for (const record of this.sessionsById.values()) {
      if (record.projectId === projectId && record.slot === slot) {
        record.agentSessionId = undefined;
        if (record.conversationOwnershipId) forgotten.add(record.conversationOwnershipId);
        record.conversationOwnershipId = undefined;
      }
    }
    for (const id of forgotten) this.forgetConversationOwnership(id);
    await (options
      ? this.pendingHibernationStore.clear(slotKey, options)
      : this.pendingHibernationStore.clear(slotKey));
  }

  /**
   * Forget the conversation a stopped lane keeps (#18358), the way closing its
   * tab does (`discardConversation`), only while the lane is still stopped and
   * keeps the conversation `expected` names, when one is given. Under the
   * lane's lock, so a provision under way has registered its session first.
   * The agent's own transcript is untouched; only Daintree's link to it goes.
   */
  async forgetKeptLane(
    projectId: string,
    slot: number,
    expected?: KeptLaneIdentity
  ): Promise<ForgetKeptLaneOutcome> {
    const store = this.pendingHibernationStore;
    if (!projectId || !store) return { status: "refused", reason: "none" };
    const slotKey = assistantSlotKey(projectId, slot);
    let forgotten: { agentId: string; agentSessionId: string } | undefined;
    const outcome = await this.withLaneLock(slotKey, async (): Promise<ForgetKeptLaneOutcome> => {
      const entry = store.get(slotKey);
      if (!entry) return { status: "refused", reason: "none" };
      if (this.laneOccupant(projectId, slot)) return { status: "refused", reason: "running" };
      if (
        this.claimsBySlotKey.has(slotKey) ||
        this.resumingSlotKeys.has(slotKey) ||
        this.pendingCapturesBySlotKey.has(slotKey)
      ) {
        return { status: "refused", reason: "busy" };
      }
      if (
        expected !== undefined &&
        (entry.agentId !== expected.agentId ||
          entry.agentSessionId !== expected.agentSessionId ||
          entry.capturedAt !== expected.capturedAt ||
          this.keptLaneRevision(projectId, slot) !== expected.revision)
      ) {
        return { status: "refused", reason: "changed" };
      }
      forgotten = { agentId: entry.agentId, agentSessionId: entry.agentSessionId };
      await this.discardConversation(projectId, slot);
      return { status: "forgotten" };
    });
    if (outcome.status === "forgotten" && forgotten) {
      for (const listener of [...this.keptLaneForgottenListeners]) {
        try {
          listener(projectId, slot, forgotten);
        } catch (err) {
          console.warn("[HelpSessionService] Kept-lane forgotten listener failed:", err);
        }
      }
    }
    return outcome;
  }

  /**
   * Which lanes of `projectId` hold an eviction-captured resume entry.
   *
   * A cold renderer knows nothing about lanes 1+ — the ephemeral per-slot
   * state is gone and only the persisted entries survive — so without this the
   * tabs for those lanes would never be recreated and their captured
   * conversations would be unreachable despite still being on disk. Returns
   * lanes in slot order.
   */
  listPendingHibernationSlots(
    projectId: string,
    options?: { isTerminalLive?: (terminalId: string) => boolean }
  ): number[] {
    if (!projectId) return [];
    const isTerminalLive = options?.isTerminalLive;
    return ASSISTANT_SLOTS.filter(
      (slot) =>
        (isTerminalLive !== undefined &&
          this.findDetachedLane(projectId, slot, isTerminalLive) !== null) ||
        Boolean(this.pendingHibernationStore?.get(assistantSlotKey(projectId, slot)))
    );
  }

  /**
   * The record serving `(projectId, slot)`: unrevoked, bound to the lane's
   * active terminal, and not on its way out through a capture-revoke. The one
   * a view could take over, if any; whether it may is the caller's question.
   */
  private findLaneBackend(projectId: string, slot: number): HelpSessionRecord | null {
    const terminalId = this.activeHelpTerminalBySlotKey.get(assistantSlotKey(projectId, slot));
    if (!terminalId) return null;
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.projectId !== projectId || record.slot !== slot) continue;
      if (this.terminalBySessionId.get(record.sessionId) !== terminalId) continue;
      if (record.ending || this.captureRevokesInFlight.has(record.sessionId)) return null;
      return record;
    }
    return null;
  }

  /** The lane's running assistant if it is pinned to the view `viewHandle`. */
  private findLaneHeldFor(
    projectId: string,
    slot: number,
    viewHandle: number | undefined,
    isTerminalLive: (terminalId: string) => boolean
  ): HelpSessionRecord | null {
    if (viewHandle === undefined || viewHandle === NO_VIEW_HANDLE) return null;
    const record = this.findLaneBackend(projectId, slot);
    if (!record || record.projectViewWebContentsId !== viewHandle) return null;
    const terminalId = this.terminalBySessionId.get(record.sessionId);
    return terminalId && isTerminalLive(terminalId) ? record : null;
  }

  /** The projects with an assistant running with no view (#13511); see `detachedSlots`. */
  detachedProjectIds(): string[] {
    const projects = new Set<string>();
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.detachedAt === undefined) continue;
      if (this.findLaneBackend(record.projectId, record.slot) === record) {
        projects.add(record.projectId);
      }
    }
    return [...projects];
  }

  /**
   * The slots of a project whose assistant is detached (#13360): still
   * running, with no view. What a returning view of the project takes over.
   */
  detachedSlots(projectId: string): number[] {
    const slots: number[] = [];
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.projectId !== projectId || record.detachedAt === undefined) {
        continue;
      }
      if (this.findLaneBackend(projectId, record.slot) === record) slots.push(record.slot);
    }
    return slots;
  }

  /**
   * The lane's detached assistant (#13360), if its PTY is still running. A
   * detached one whose PTY has exited has nobody left to end it: it is revoked
   * here, as the next view would on taking it over, so a dead lane never reads
   * as running. Its conversation pointer was written at spawn and stays.
   */
  private findDetachedLane(
    projectId: string,
    slot: number,
    isTerminalLive: (terminalId: string) => boolean
  ): HelpSessionRecord | null {
    const record = this.findLaneBackend(projectId, slot);
    if (!record || record.detachedAt === undefined) return null;
    const terminalId = this.terminalBySessionId.get(record.sessionId);
    if (terminalId && isTerminalLive(terminalId)) return record;
    void this.revokeSession(record.sessionId).catch((err: unknown) => {
      console.warn("[HelpSessionService] Revoking an exited detached assistant failed:", err);
    });
    return null;
  }

  /**
   * Revoke every prior session occupying `(projectId, slot)`.
   *
   * Scoped to the lane since #12108. The #7509 property is unchanged and lives
   * in the ORDER below, not in the breadth of the filter: the record leaves
   * `sessionsByToken` before the fire-and-forget PTY kill, so even a dropped
   * kill IPC leaves an orphan whose bearer no longer validates. Narrowing the
   * filter only stops us killing sessions in other lanes, which are live
   * sessions the user asked for rather than orphans.
   *
   * This is why `record.slot` is required rather than optional: a record whose
   * lane were unknown would be displaced by nobody and would protect nobody.
   */
  private displacePriorSessions(projectId: string, slot: number, keepClaimId?: string): void {
    const slotKey = assistantSlotKey(projectId, slot);
    const priors = [...this.sessionsById.values()].filter(
      (record) => record.projectId === projectId && record.slot === slot && !record.revoked
    );
    for (const prior of priors) {
      prior.revoked = true;
      // A displaced launch leaves no claim behind (#14981), except the one a
      // resuming provision brought, which is the new launch's.
      if (prior.heldClaimId !== keepClaimId) this.releaseLaunchClaim(prior);
      this.sessionsByToken.delete(prior.token);
      this.dropSessionRecord(prior);
      // #9639: if this displaced session owns an in-flight capture, release
      // ownership so its late finalize can't write the old resume ID over the
      // fresh session now taking this lane. The entry itself stays (#13205):
      // the new launch replaces it when it spawns, and a provision that fails
      // before then must not cost the user the conversation it was resuming.
      if (this.pendingCapturesBySlotKey.get(slotKey) === prior.sessionId) {
        this.pendingCapturesBySlotKey.delete(slotKey);
      }
      const terminalId = this.terminalBySessionId.get(prior.sessionId);
      if (terminalId) {
        this.terminalBySessionId.delete(prior.sessionId);
        this.revokeLanePluginGrants(terminalId);
        this.killTerminal(terminalId, "help-session-displaced");
      }
      // Tear down the displaced session's live MCP transport too (#9151).
      // Displacement is just a same-lane re-provision flavour of revoke —
      // without this the old bearer keeps its tier/grants/pin with no idle
      // reaper to end it (#18517), exactly the stale state this issue closes on
      // the `revokeSession` path.
      try {
        this.onMcpSessionRevokedFn?.(prior.token, prior.sessionId);
      } catch (err) {
        console.warn(
          "[HelpSessionService] MCP session teardown during displacement failed:",
          prior.sessionId,
          err
        );
      }
      this.emitSessionEnded(prior, "displaced");
    }
    // Also clear any stale active-terminal binding the renderer never
    // confirmed via `markTerminalForToken` — leaving it would leak this
    // lane's binding and cause the next `markTerminalForToken` to kill
    // the wrong PTY.
    this.activeHelpTerminalBySlotKey.delete(slotKey);
  }

  private killTerminal(terminalId: string, reason: string): void {
    if (!this.ptyClient) return;
    try {
      this.ptyClient.kill(terminalId, reason);
    } catch (err) {
      console.warn(
        "[HelpSessionService] Failed to kill displaced help PTY:",
        terminalId,
        reason,
        err
      );
    }
  }

  private removeTerminalFromMaps(terminalId: string): void {
    for (const [pid, tid] of this.activeHelpTerminalBySlotKey.entries()) {
      if (tid === terminalId) this.activeHelpTerminalBySlotKey.delete(pid);
    }
    for (const [sid, tid] of this.terminalBySessionId.entries()) {
      if (tid === terminalId) this.terminalBySessionId.delete(sid);
    }
  }

  async revokeByWebContentsId(webContentsId: number): Promise<void> {
    // A dead view can never release the claims it held; free them so another
    // view can still resume those lanes.
    for (const [slotKey, claim] of this.claimsBySlotKey) {
      if (claim.ownerWebContentsId === webContentsId) this.claimsBySlotKey.delete(slotKey);
    }
    // An assistant that has run with no view outlives this one too (#13511).
    const targets = [...this.sessionsById.values()].filter(
      (record) =>
        record.projectViewWebContentsId === webContentsId && !this.detachIfOutlivesView(record)
    );
    // LRU eviction destroys the renderer for a project the user almost
    // certainly intends to return to — capture the agent's resume ID
    // before killing so the next open resumes the conversation. A crash
    // lands here too (#12954), keeping the same id across its reload.
    await Promise.all(
      targets.map((record) =>
        this.revokeSession(record.sessionId, { captureHibernation: true, rendererGone: true })
      )
    );
  }

  /**
   * A remote view's endpoint closed (#13360): eviction, the Shell quitting or
   * restarting, or a link that stayed down past its resume grace. The view is
   * gone, but the assistant it launched is a process on this host like any
   * grid agent, and may be in the middle of work nobody can see: a scheduled
   * wakeup, a monitor, subagents. So a running one is detached rather than
   * killed — its PTY, bearer and lane stay, its tool calls run on the host
   * with no view (#13511), and the next view of the same project takes it
   * over through `adoptDetachedSession`.
   *
   * A session that never got a PTY has nothing worth keeping and is revoked,
   * as before. A local view's WebContents going is `revokeByWebContentsId`,
   * which keeps only an assistant that has already run with no view.
   */
  async detachByWebContentsId(webContentsId: number): Promise<void> {
    if (!isRemoteEndpointHandle(webContentsId)) return this.revokeByWebContentsId(webContentsId);
    for (const [slotKey, claim] of this.claimsBySlotKey) {
      if (claim.ownerWebContentsId === webContentsId) this.claimsBySlotKey.delete(slotKey);
    }
    const revokes: Promise<void>[] = [];
    for (const record of [...this.sessionsById.values()]) {
      if (record.revoked || record.projectViewWebContentsId !== webContentsId) continue;
      if (this.findLaneBackend(record.projectId, record.slot) === record) {
        record.outlivesView = true;
        this.detachIfOutlivesView(record);
      } else {
        revokes.push(this.revokeSession(record.sessionId));
      }
    }
    await Promise.all(revokes);
  }

  /**
   * Leave a running assistant that has had no view before with none again,
   * rather than end it with the view that was showing it (#13511): unpinned to
   * `NO_VIEW_HANDLE`, its transports retired so it reconnects onto the host's
   * own route, its panel's open state kept for the next view. False when it
   * is to be ended instead: it never ran without a view, or its lane's PTY
   * isn't its own.
   */
  private detachIfOutlivesView(record: HelpSessionRecord): boolean {
    if (record.revoked || record.outlivesView !== true) return false;
    if (this.findLaneBackend(record.projectId, record.slot) !== record) return false;
    const repinned = record.projectViewWebContentsId !== NO_VIEW_HANDLE;
    if (record.detachedAt === undefined) {
      record.detachedAt = Date.now();
      record.panelOpenAtDetach = this.panelOpenByProjectId.get(record.projectId) === true;
    }
    record.windowId = NO_VIEW_HANDLE;
    record.projectViewWebContentsId = NO_VIEW_HANDLE;
    if (repinned) {
      try {
        this.onMcpSessionRepinnedFn?.(record.token);
      } catch (err) {
        console.warn("[HelpSessionService] Resetting a detached assistant's MCP failed:", err);
      }
      this.emitLaneDetached(record.projectId);
    }
    return true;
  }

  /**
   * Hand the lane's running assistant to the view `webContentsId` (#13360),
   * a remote view's endpoint handle or, since #13511, one of this machine's
   * own project views. The caller has already established that the view is
   * bound to `projectId` on this host; this decides whether the lane has an
   * assistant to give it:
   *
   * - `adopted`: a detached one, or one already pinned to this very view (a
   *   launch superseded after the host had moved it over can claim it again).
   *   Its record is re-pinned and its MCP transports are retired so the
   *   client reconnects onto the new pin; the PTY, bearer, conversation and
   *   ownership principal are untouched.
   * - `occupied`: another live view has it. Nothing changes.
   * - `absent`: nothing runs in the lane. A detached record whose PTY turns
   *   out to be gone is revoked on the way.
   *
   * Runs under the lane's provision lock, so a take-over and a launch that
   * would displace the assistant are strictly ordered. `probe` answers whether
   * the PTY still runs (null when it doesn't) and what a pane needs to show
   * it; it is awaited, so everything is re-checked after it.
   */
  async adoptDetachedSession(
    projectId: string,
    slot: number,
    webContentsId: number,
    probe: (terminalId: string) => Promise<HelpAdoptProbe | null>,
    /** `windowId`: a local view's BrowserWindow; a remote view's handle stands in for it. */
    options?: { keepRestoreIntent?: boolean; windowId?: number }
  ): Promise<HelpAdoptResult> {
    if (
      this.disposed ||
      !projectId ||
      !Number.isInteger(webContentsId) ||
      webContentsId === NO_VIEW_HANDLE
    ) {
      return { status: "absent" };
    }
    const claimableBy = (record: HelpSessionRecord): boolean =>
      record.detachedAt !== undefined || record.projectViewWebContentsId === webContentsId;
    const slotKey = assistantSlotKey(projectId, slot);
    return this.withLaneLock(slotKey, async () => {
      const record = this.findLaneBackend(projectId, slot);
      // Coming back on its own: a launch that only restores or starts itself
      // stands down rather than start a fresh conversation over it.
      if (!record) {
        return this.resumingSlotKeys.has(slotKey) ? { status: "occupied" } : { status: "absent" };
      }
      if (!claimableBy(record)) return { status: "occupied" };
      const terminalId = this.terminalBySessionId.get(record.sessionId)!;

      let probed: HelpAdoptProbe | null;
      try {
        probed = await probe(terminalId);
      } catch (err) {
        // Not knowing is not the same as gone: leave it running, and tell the
        // caller the lane is taken rather than invite it to launch over it.
        console.warn("[HelpSessionService] Probing a detached assistant failed:", err);
        return { status: "occupied" };
      }

      const current = this.findLaneBackend(projectId, slot);
      if (!current) return { status: "absent" };
      if (current !== record || !claimableBy(record)) return { status: "occupied" };
      // Rebound to another PTY while the probe was out: what it answered was
      // about a terminal the session no longer runs.
      if (this.terminalBySessionId.get(record.sessionId) !== terminalId) {
        return { status: "occupied" };
      }
      if (!probed) {
        await this.revokeSession(record.sessionId);
        return { status: "absent" };
      }

      const repinned = record.projectViewWebContentsId !== webContentsId;
      const wasDetached = record.detachedAt !== undefined;
      record.windowId = options?.windowId ?? webContentsId;
      record.projectViewWebContentsId = webContentsId;
      delete record.detachedAt;
      // A host taking it over for a view whose panel hasn't shown it yet keeps
      // whether the panel was open, so that view's cold restore can still open it.
      if (options?.keepRestoreIntent !== true) delete record.panelOpenAtDetach;
      // Only a pin that moved needs its transports retired. The view that
      // already holds it showing it again must not cut a healthy connection.
      if (repinned) {
        try {
          this.onMcpSessionRepinnedFn?.(record.token);
        } catch (err) {
          console.warn("[HelpSessionService] Resetting a taken-over assistant's MCP failed:", err);
        }
      }
      if (wasDetached) {
        const lane = { projectId, slot, agentId: record.agentId };
        for (const listener of [...this.sessionReattachedListeners]) {
          try {
            listener(lane);
          } catch (err) {
            console.warn("[HelpSessionService] Session-reattached listener failed:", err);
          }
        }
      }
      return {
        status: "adopted",
        lane: {
          sessionId: record.sessionId,
          terminalId,
          agentId: record.agentId,
          cwd: probed.cwd ?? null,
          title: probed.title ?? null,
          agentState: probed.agentState ?? null,
          waitingReason: probed.waitingReason ?? null,
          lastStateChange: probed.lastStateChange ?? null,
          ...(record.launchPreset?.presetId && {
            agentPresetId: record.launchPreset.presetId,
          }),
          cols: probed.cols ?? null,
          rows: probed.rows ?? null,
        },
      };
    });
  }

  /**
   * A PTY exited (#13360). A detached assistant has no view to notice that,
   * so its session goes here, as the view's own exit handling would have
   * ended it — otherwise its bearer would stay valid and its lane look taken
   * for as long as nobody asks after the project. The conversation pointer
   * written at spawn stays, so the next view resumes it. An attached session
   * is left to its view, as before, unless it has run with no view (#13511):
   * its view going later would otherwise keep the exited run as a detached one.
   */
  handleTerminalExit(terminalId: string): void {
    if (!terminalId) return;
    for (const [sessionId, boundId] of [...this.terminalBySessionId]) {
      if (boundId !== terminalId) continue;
      const record = this.sessionsById.get(sessionId);
      if (!record || record.revoked) continue;
      if (record.detachedAt === undefined && record.outlivesView !== true) continue;
      void this.revokeSession(sessionId).catch((err: unknown) => {
        console.warn("[HelpSessionService] Revoking an exited detached assistant failed:", err);
      });
    }
  }

  async revokeByWindowId(windowId: number): Promise<void> {
    const targets = [...this.sessionsById.values()].filter(
      (record) => record.windowId === windowId && !this.detachIfOutlivesView(record)
    );
    // Window close = user is done with this window but the project lives on
    // in other windows / future launches. Capture the resume ID so the next
    // open in any window picks the conversation back up.
    await Promise.all(
      targets.map((record) => this.revokeSession(record.sessionId, { captureHibernation: true }))
    );
  }

  /**
   * Three entry points capture-revoke a project's help sessions ahead of a
   * project-wide teardown: the idle-background auto-close sweep (#10830),
   * `project:sleep`, and `project:close` with `killTerminals` (#12181). All
   * three take the same conversation-preserving path as LRU eviction, so the
   * next open resumes where the user left off. The renderer's own hibernate
   * timer can't do this itself, because a parked project view freezes timers
   * (the #10739 class).
   *
   * The sweep never hands us a LIVE assistant: since #11807 it treats one as a
   * hard floor and skips the project entirely, because nothing tells main
   * whether an idle-looking assistant is merely at its prompt or sitting on a
   * scheduled wakeup. Its records are the non-live ones — a terminal that
   * exited under its own steam (nothing drops that binding), or a session
   * provisioned but never bound. Sleep and close are the opposite: the user
   * asked for the teardown, so a live assistant behind a still-live project
   * view is the normal case and the capture path really runs. That is what
   * makes the renderer's own no-capture revoke of the same session racing us
   * reachable, and why `revokeSession` finalizes only under the ownership flag.
   */
  async revokeByProjectId(projectId: string): Promise<void> {
    const targets = [...this.sessionsById.values()].filter(
      (record) => record.projectId === projectId
    );
    await Promise.all(
      targets.map((record) => this.revokeSession(record.sessionId, { captureHibernation: true }))
    );
  }

  async revokeAll(): Promise<void> {
    // App shutdown — no time to await gracefulKill round-trips, so we skip
    // capture here. Every lane's pointer is already on disk: written at spawn
    // (`recordLaneLaunchForToken`), refined by shutdown's own graceful-kill
    // pass (`noteCapturedConversationForTerminal`), and left in place by this
    // plain revoke (#13205).
    const targets = [...this.sessionsById.values()];
    await Promise.all(targets.map((record) => this.revokeSession(record.sessionId)));
    // Claims are launch-scoped; nothing can release one across a restart. The
    // persisted entries themselves are untouched — they are what brings each
    // lane back on the next boot (#13205).
    this.claimsBySlotKey.clear();
    // A spawn's pointer write or a discard's clear may still be queued; the
    // process is about to exit, so let it land rather than lose it.
    await this.pendingHibernationStore?.flush();
  }

  /**
   * Sweeps legacy per-launch session dirs left over from the old model
   * (UUID-named — no longer match the per-project path-hash naming). The
   * current per-project dirs persist indefinitely so the user's workspace-
   * trust acceptance carries across launches; we'll add a project-deletion
   * hook later when projects can be removed from Daintree.
   *
   * Project-hash dirs are kept, but their `.mcp.json` is checked for a
   * `daintree` entry whose Bearer token isn't in `sessionsByToken`. Tokens
   * never rehydrate across restarts, so any literal token left from a
   * previous boot is dead — strip it before a `claude` started in that
   * cwd (outside the help-panel flow) reads it and 401s.
   */
  async gcStaleSessions(): Promise<void> {
    const sessionsRoot = this.getSessionsRoot();
    let entries: string[];
    try {
      entries = await fs.readdir(sessionsRoot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      console.warn("[HelpSessionService] Failed to read sessions root for GC:", err);
      return;
    }

    await Promise.all(
      entries.map(async (entry) => {
        const entryPath = path.join(sessionsRoot, entry);
        if (this.isProjectHashDirName(entry)) {
          await this.sessionFiles.stripStaleDaintreeMcpEntry(entryPath);
          await this.sessionFiles.sweepStaleLaneConfigs(entryPath);
          await this.sessionFiles.stripAntigravityDaintreeEntry(entryPath);
          return;
        }
        // Everything else goes: per-launch UUID directories from the oldest
        // model, and the `<hash>-sN` per-lane directories that preceded the
        // shared one. Neither can be resumed from — their agents' resume ids
        // were captured against a cwd nothing launches in any more.
        await this.sessionFiles.removeSessionDir(entryPath);
      })
    );
  }

  /**
   * Arm the periodic orphan-bearer sweep (#10698). Wired once at app boot from
   * `globalServicesInit`. Idempotent and a no-op after `dispose`. The timer is
   * `unref`'d so it never keeps the process alive on its own.
   */
  startOrphanSweep(): void {
    if (this.disposed || this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      try {
        this.sweepOrphanSessions(ORPHAN_SESSION_MAX_AGE_MS);
      } catch (err) {
        console.warn("[HelpSessionService] Orphan-bearer sweep failed:", err);
      }
    }, ORPHAN_SESSION_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * Revoke every unrevoked session record that was minted more than `maxAgeMs`
   * ago but never bound to a PTY terminal — an orphaned provisional bearer
   * whose launch was abandoned without the renderer revoking its token. Bound
   * sessions (present in `terminalBySessionId`) are skipped regardless of age:
   * a healthy long-running assistant must never be swept. Snapshots the target
   * list before mutating so the `revokeSession` map deletes don't disturb the
   * iteration.
   */
  async sweepOrphanSessions(maxAgeMs: number): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    const orphans = [...this.sessionsById.values()].filter(
      (record) =>
        !record.revoked &&
        !this.terminalBySessionId.has(record.sessionId) &&
        record.createdAt <= cutoff
    );
    await Promise.all(
      orphans.map((record) => {
        this.releaseLaunchClaim(record);
        return this.revokeSession(record.sessionId);
      })
    );
  }

  dispose(): void {
    this.disposed = true;
    this.unwatchStandingRuns?.();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    void this.revokeAll();
  }

  /**
   * Whether `name` is a session directory we own and must keep.
   *
   * Load-bearing: `gcStaleSessions` recursively DELETES every directory this
   * rejects. Only a project hash passes, bare or qualified by an agent key —
   * every lane of a project on one agent shares it — so both legacy shapes are
   * collected: per-launch UUID directories from the oldest model, and the
   * `<hash>-sN` per-lane directories that preceded the shared one. See
   * `isAssistantSessionDirName` for why neither is worth keeping.
   */
  private isProjectHashDirName(name: string): boolean {
    return isAssistantSessionDirName(name, PROJECT_HASH_LEN);
  }

  /**
   * The MCP server module, imported lazily (it is a cycle at load time) and
   * exactly once. Two lanes provisioning at the same moment used to issue two
   * concurrent `import()`s of it, which is one more than the module system
   * guarantees to resolve identically — under vitest the second escaped the
   * module mock and loaded the real service. One shared promise, one import.
   */
  private mcpServerModule: Promise<typeof import("./McpServerService.js")> | null = null;

  /**
   * Hands the MCP server what one assistant addressing another needs (#13496),
   * once, before any session that may name an assistant is admitted. A session
   * reads it when it opens, so this runs at the server's start, at a help
   * session's provision, and before a host opens a session for another
   * machine's assistant, which can come before this process ran one of its own.
   */
  async ensureAssistantControl(): Promise<void> {
    if (this.assistantControlWired) return;
    const [
      { mcpServerService },
      { liveAssistantTerminalControl },
      { liveGlobalWorkerSteer },
      { extractReply },
      { getPtyClient },
      { projectStore },
      { globalAssistantCoordinatorSlot },
    ] = await Promise.all([
      this.loadMcpServerModule(),
      import("./assistants/AssistantTerminalControl.js"),
      import("./assistants/GlobalWorkerSteer.js"),
      import("./mcp-server/terminalNotify.js"),
      import("../window/serviceRefs.js"),
      import("./ProjectStore.js"),
      import("./globalAssistant.js"),
    ]);
    if (this.assistantControlWired) return;
    mcpServerService.setAssistantControl({
      control: liveAssistantTerminalControl({
        help: this,
        pty: () => getPtyClient(),
        extractReply,
        projectName: (projectId) => projectStore.getProjectById(projectId)?.name ?? null,
        queue: () => mcpServerService.getWorkerSteerQueue(),
        // Read synchronously at each call, so resolving a target and stamping
        // a send see the same side of a handover (#18280).
        globalCoordinatorSlot: () => globalAssistantCoordinatorSlot(),
        awaitsTools: (sessionId) => mcpServerService.helpAwaitsTools(sessionId),
      }),
      steer: liveGlobalWorkerSteer({
        pty: () => getPtyClient(),
        isAssistantTerminal: (terminalId) => this.isHelpTerminal(terminalId),
        queue: () => mcpServerService.getWorkerSteerQueue(),
      }),
      sessionProject: (sessionId) => this.getSessionLane(sessionId)?.projectId ?? null,
      sessionAgent: (sessionId) => this.getSessionAgent(sessionId),
    });
    this.assistantControlWired = true;
  }

  private loadMcpServerModule(): Promise<typeof import("./McpServerService.js")> {
    this.mcpServerModule ??= import("./McpServerService.js");
    return this.mcpServerModule;
  }

  private validateProvisionInput(input: ProvisionInput): void {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid provision input");
    }
    if (typeof input.projectId !== "string" || !input.projectId.trim()) {
      throw new Error("projectId is required");
    }
    if (typeof input.projectPath !== "string" || !input.projectPath.trim()) {
      throw new Error("projectPath is required");
    }
    // The checkpoint bucket is keyed by this id, so refuse an unusable one here,
    // before the prior lane is displaced.
    if (!isSafeCheckpointSegment(runCheckpointKeyFor(input.projectId))) {
      throw new Error("projectId is not usable as a run-checkpoint key");
    }
    // Absent means slot 0 (pre-slot callers and fixtures). Present but invalid
    // is a caller bug: clamping it would silently displace whichever lane the
    // clamp landed on, which is exactly the cross-lane kill the slot key
    // exists to prevent.
    if (input.slot !== undefined && !isValidAssistantSlot(input.slot)) {
      throw new Error(
        `slot must be an integer in [0, ${ASSISTANT_SLOTS.length}) — got ${String(input.slot)}`
      );
    }
    if (!path.isAbsolute(input.projectPath)) {
      throw new Error("projectPath must be absolute");
    }
    // A view on another machine has neither a window nor a WebContents here:
    // its endpoint's negative handle stands in for both, and is the only
    // negative value either may carry.
    const remoteHandle =
      Number.isInteger(input.projectViewWebContentsId) &&
      isRemoteEndpointHandle(input.projectViewWebContentsId) &&
      input.windowId === input.projectViewWebContentsId;
    if (!remoteHandle) {
      if (!Number.isInteger(input.windowId) || input.windowId < 0) {
        throw new Error("windowId must be a non-negative integer");
      }
      if (!Number.isInteger(input.projectViewWebContentsId) || input.projectViewWebContentsId < 0) {
        throw new Error("projectViewWebContentsId must be a non-negative integer");
      }
    }
    // No view means another assistant started it, and names which one.
    const noView =
      input.windowId === NO_VIEW_HANDLE && input.projectViewWebContentsId === NO_VIEW_HANDLE;
    if (input.global === true) {
      if (!noView || input.startedBy !== undefined || !isGlobalAssistantId(input.projectId)) {
        throw new Error("The global assistant has no view, no asker and its own id");
      }
    } else if (input.switchingTo !== undefined) {
      throw new Error("Only the global assistant switches to an earlier conversation");
    } else if (isGlobalAssistantId(input.projectId)) {
      throw new Error("That project id is reserved for the global assistant");
    } else if (noView !== (input.startedBy !== undefined)) {
      throw new Error("A session provisioned with no view must say who started it, and only then");
    }
    if (input.startedBy && !isValidStartedBy(input.startedBy)) {
      throw new Error(
        "startedBy needs its asking help session, and a relay's sender and link session"
      );
    }
    if (typeof input.agentId !== "string" || !input.agentId.trim()) {
      throw new Error("agentId is required");
    }
    // Use the wired list (stable + experimental) so an experimental-tier help
    // session can provision even though the picker (driven by the stable-only
    // list) keeps it hidden until promoted. Deprecated-tier agents (e.g.
    // gemini) are excluded here and cannot provision a help session.
    if (!getAssistantWiredAgentIds().includes(input.agentId)) {
      // Separate the two refusals. A tier or registration miss is a
      // configuration choice, but an agent whose declared injection mode has no
      // implementation used to clear this gate and then match none of the
      // literal-id branches below — provisioning a real session dir, bearer and
      // probed port for an agent that would launch entirely unwired (#12262).
      // Both messages keep the "not assistant-supported" wording the renderer
      // and existing callers already match on.
      const supports = getEffectiveAgentConfig(input.agentId)?.supports;
      if (supports && !hasAssistantMcpImplementation(input.agentId)) {
        throw new HelpSessionError(
          "UNSUPPORTED_ASSISTANT_AGENT",
          `agentId "${input.agentId}" is not assistant-supported: Daintree implements no "${supports.mcpInjection}" MCP wiring for it`
        );
      }
      throw new Error(`agentId "${input.agentId}" is not assistant-supported`);
    }
  }

  private readSettings(): {
    daintreeControl: boolean;
    docSearch: boolean;
    runbookSearch: boolean;
    tier: HelpAssistantTier;
    bypassPermissions: boolean;
    loadGlobalHooksAndServers: boolean;
    daintreeConfirmations: HelpAssistantDaintreeConfirmations;
    daintreeConfirmationsExcept: string[];
  } {
    const stored = (store.get("helpAssistant") as Record<string, unknown> | undefined) ?? {};
    // Read-time migration from the legacy `skipPermissions` boolean. This
    // mirrors the IPC handler's `sanitizeStored` exactly — both must stay in
    // lockstep so a session provisioned during the same boot as a renderer
    // settings load reads identical values from the store.
    const legacySkip = typeof stored.skipPermissions === "boolean" ? stored.skipPermissions : null;
    const tier: HelpAssistantTier =
      normalizeHelpAssistantTier(stored.tier) ??
      (legacySkip !== null ? (legacySkip ? "full" : "core") : DEFAULT_TIER);
    const bypassPermissions =
      typeof stored.bypassPermissions === "boolean"
        ? stored.bypassPermissions
        : legacySkip !== null
          ? legacySkip
          : DEFAULT_BYPASS_PERMISSIONS;
    return {
      daintreeControl:
        typeof stored.daintreeControl === "boolean"
          ? stored.daintreeControl
          : DEFAULT_DAINTREE_CONTROL,
      docSearch: typeof stored.docSearch === "boolean" ? stored.docSearch : DEFAULT_DOC_SEARCH,
      runbookSearch:
        typeof stored.runbookSearch === "boolean" ? stored.runbookSearch : DEFAULT_RUNBOOK_SEARCH,
      tier,
      bypassPermissions,
      // Opt-in only: anything but an explicit stored `true` keeps user MCP
      // servers and hooks out of the session.
      loadGlobalHooksAndServers: stored.loadGlobalHooksAndServers === true,
      daintreeConfirmations: isHelpAssistantDaintreeConfirmations(stored.daintreeConfirmations)
        ? stored.daintreeConfirmations
        : "inherit",
      daintreeConfirmationsExcept: sanitizeDelegatedConfirmations(
        stored.daintreeConfirmationsExcept
      ),
    };
  }

  /**
   * Returns the per-session env vars for the assistant scratch folder and the
   * durable run-checkpoint bucket (plus this session's writer id).
   * Injected into the PTY spawn env for every help-session agent — Claude,
   * Codex, and Copilot all read env vars from their PTY parent, so this
   * single getter covers them all. Pairs with the markdown addendum
   * written into the session dir at provision time, which tells the agent
   * to use this dir for any temporary or scratch files. Returns null for
   * unknown / revoked tokens so the spawn handler skips the merge.
   */
  getAssistantScratchEnv(token: string): Record<string, string> | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    return {
      [ASSISTANT_SCRATCH_ENV_VAR]: record.scratchPath,
      [ASSISTANT_RUN_CHECKPOINT_ENV_VAR]: record.runCheckpointPath,
      [ASSISTANT_RUN_CHECKPOINT_WRITER_ENV_VAR]: record.sessionId,
    };
  }

  /**
   * Returns the snapshot of the user's CLI bypass preference taken at
   * provision time. `lifecycle.ts` reads this to decide whether to append
   * `--dangerously-skip-permissions` to the assistant spawn command —
   * decoupled from `tier` (which controls MCP capability) so the two
   * controls are truly orthogonal.
   */
  getBypassPermissions(token: string): boolean {
    if (!token) return false;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return false;
    return record.bypassPermissions;
  }

  private getSessionsRoot(): string {
    return path.join(app.getPath("userData"), SESSIONS_DIR_NAME);
  }

  /**
   * The directory `agentId`'s assistant lanes of `projectPath` run in — the
   * same path `provisionSession` derives — so a reader can find the
   * transcripts that agent filed under it (#13206). Pure: never creates the
   * directory. An agent with a directory per lane answers for `slot`.
   */
  getSessionPathForProject(projectPath: string, agentId: string, slot = 0): string {
    return path.join(
      this.getSessionsRoot(),
      agentSessionDirName(projectPathHash(projectPath), agentId, slot)
    );
  }

  /**
   * The directory every assistant lane of `projectPath` ran in before lanes on
   * different agents were split apart — the bare project hash, now Claude's.
   * A non-Claude agent's earlier conversations were filed against it.
   */
  getLegacySessionPathForProject(projectPath: string): string {
    return path.join(this.getSessionsRoot(), assistantSessionDirName(projectPathHash(projectPath)));
  }

  /**
   * Resolves once the in-process MCP server is bound and listening, OR
   * throws if it cannot be made ready. Daintree control on the assistant is
   * meaningless without a live MCP server, so we treat unreachable as a
   * hard launch failure rather than silently degrading the session.
   *
   * Defense-in-depth:
   *
   * - Force-enables the persisted `mcpServer.enabled` flag if it's off. The
   *   shipped defaults can ship `daintreeControl: true` alongside
   *   `mcpServer.enabled: false`, so a fresh install would otherwise hit
   *   this path with the server disabled and `start()` would silently
   *   no-op (`McpServerService.start()` early-returns when `!isEnabled()`).
   *   The IPC handler for `helpAssistant.setSettings` couples the toggle
   *   going forward; this handles boot.
   * - Wires the help-token validator on `McpServerService`. The deferred
   *   `mcp-server` task in `windowServices.ts` also wires this — but the
   *   renderer can call `provisionSession` before that task drains, so we
   *   register here too. The setter is idempotent.
   */
  private async ensureMcpServerReady(): Promise<void> {
    if (!this.mcpRegistry) {
      throw new Error("MCP registry not yet wired (app still initializing)");
    }
    const { mcpServerService } = await this.loadMcpServerModule();
    mcpServerService.setHelpTokenValidator((token) => this.validateToken(token));
    mcpServerService.setHelpSessionWebContentsResolver((token) =>
      this.getWebContentsIdForToken(token)
    );
    mcpServerService.setHelpSessionViewlessProjectResolver((token) =>
      this.getViewlessProjectForToken(token)
    );
    mcpServerService.setHelpSessionActionContextResolver((token) =>
      this.getActionContextForToken(token)
    );
    mcpServerService.setHelpSessionIdResolver((token) => this.getSessionIdForToken(token));
    mcpServerService.setSessionIdResolver((terminalId) => this.getSessionIdForTerminal(terminalId));
    mcpServerService.setHelpSessionTerminalResolver((sessionId) =>
      this.getTerminalIdForSession(sessionId)
    );
    await this.ensureAssistantControl();
    // Eager MCP-session teardown on revoke (#9151). Idempotent re-set.
    this.setOnMcpSessionRevoked((token, sessionId) =>
      mcpServerService.disconnectHelpBearer(token, sessionId)
    );
    this.setOnMcpSessionRepinned((token) => mcpServerService.resetHelpTransports(token));
    this.setOnSessionCliRestarting((token, sessionId) =>
      mcpServerService.restartHelpTools(token, sessionId)
    );
    this.setConversationOwnershipListener(conversationOwnershipFor(mcpServerService));
    mcpServerService.setAssistantLaneReader(this);
    if (!mcpServerService.isEnabled()) {
      // setEnabled() will only call start() internally if it has its own
      // `registry` already set — which it doesn't on cold boot if the
      // deferred `mcp-server` task hasn't drained yet. So we just persist
      // the enabled flag here and rely on the explicit start() below to
      // bind the server with our `mcpRegistry`.
      await mcpServerService.setEnabled(true);
    }
    if (!mcpServerService.isRunning) {
      await mcpServerService.start(this.mcpRegistry);
    }
    if (!mcpServerService.isRunning) {
      const snapshot = mcpServerService.getRuntimeState();
      throw new Error(
        snapshot.lastError ?? "MCP server is not running (state: " + snapshot.state + ")"
      );
    }

    // `isRunning` only proves the OS socket is bound. Issue an active
    // self-probe (real `initialize` round-trip with the bearer) so we
    // don't write `.mcp.json` and launch the assistant against a server
    // that hangs or 500s on the first request.
    //
    // Probe targets `/mcp` (Streamable HTTP) before the help token exists.
    // After the session record is registered, `doProvision()` also probes
    // `/sse` with the freshly minted assistant bearer that Claude will use.
    const port = mcpServerService.currentPort;
    const apiKey = mcpServerService.currentApiKey;
    if (port === null || !apiKey) {
      throw new Error("MCP server is running but port or API key is unavailable");
    }
    await probeMcpServer(port, apiKey);
  }

  /**
   * Best-effort: persist a `mcp-not-ready` turn-outcome record so the audit
   * captures pre-turn provisioning failures alongside FSM-driven outcomes.
   * Swallows errors — the audit write must never mask the original
   * `HelpSessionError` the caller is about to throw.
   */
  private async recordMcpNotReady(sessionId: string | null, detail: string): Promise<void> {
    try {
      const { mcpServerService } = await this.loadMcpServerModule();
      mcpServerService.recordTurnOutcome({
        outcome: "mcp-not-ready",
        sessionId,
        detail,
      });
    } catch (err) {
      console.warn("[HelpSessionService] Failed to record mcp-not-ready outcome:", err);
    }
  }

  private async getMcpPort(daintreeControl: boolean): Promise<number | null> {
    if (!daintreeControl) return null;
    try {
      const { mcpServerService } = await this.loadMcpServerModule();
      return mcpServerService.currentPort;
    } catch {
      return null;
    }
  }

  /**
   * Returns the cached `--mcp-config` flag pair for a Claude help session.
   * lifecycle.ts appends it to the spawn command after the help token
   * validates. Returns null for unknown / revoked tokens or non-Claude
   * sessions, so the spawn handler never injects the flag for the wrong agent.
   */
  getClaudeLaunchArgs(token: string): string[] | null {
    if (!token) return null;
    const record = this.sessionsByToken.get(token);
    if (!record || record.revoked) return null;
    if (record.agentId !== "claude") return null;
    return record.claudeLaunchArgs ?? [];
  }

  private async readProjectFacts(
    projectId: string,
    projectPath: string
  ): Promise<HelpSessionProjectFacts> {
    const reader = this.projectMetadataReader;
    if (!reader) return {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader(projectId, projectPath),
        new Promise<HelpSessionProjectFacts>((resolve) => {
          timer = setTimeout(() => {
            console.warn("[HelpSessionService] Project metadata read timed out; omitting it");
            resolve({});
          }, PROJECT_METADATA_READ_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      console.warn(
        "[HelpSessionService] Project metadata read failed; omitting it:",
        formatErrorMessage(err, "unknown error")
      );
      return {};
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export const helpSessionService = new HelpSessionService();
setScheduledRunOfSession((sessionId) => helpSessionService.getScheduledRunOf(sessionId));
publishHelpSessionService(helpSessionService);
