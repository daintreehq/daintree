import { randomUUID } from "node:crypto";
import { MAX_ASSISTANT_SLOTS } from "../../../shared/config/assistantSlots.js";
import { isGlobalAssistantId } from "../../../shared/config/globalAssistant.js";
import type { AgentLastMessageObserved } from "../../../shared/types/agentLastMessage.js";
import {
  ASSISTANT_TARGET_REFUSALS,
  type AssistantEntry,
  type AssistantForgetArgs,
  type AssistantForgetResult,
  type AssistantListResult,
  type AssistantSelf,
  type AssistantResumeArgs,
  type AssistantStartArgs,
  type AssistantStartResult,
  type GlobalAssistantEntry,
  type AssistantListEntry,
  type GlobalAssistantRole,
  type KeptAssistantSlot,
} from "../../../shared/types/assistantControl.js";
import type { AgentId, AgentState, WaitingReason } from "../../../shared/types/agent.js";
import type { TerminalHandback } from "../../../shared/types/handback.js";
import { readTailSnapshot, tailCapturedOutput } from "../../../shared/utils/artifactParser.js";
import {
  stampAssistantPrompt,
  stampGlobalPeerAssistantPrompt,
  stampSiblingAssistantPrompt,
  stampUpwardAssistantPrompt,
  type GlobalAssistantPeerSender,
  type SiblingAssistantLane,
} from "../../../shared/utils/assistantProvenance.js";
import { appendHandbackInstruction, mintHandbackCode } from "../../../shared/utils/handback.js";
import { assessInterruptCandidate } from "../../../shared/utils/terminalInterrupt.js";
import { isBuiltInAgentId } from "../../../shared/config/agentIds.js";
import { getAgentDisplayTitle } from "../../../shared/config/agentRegistry.js";
import { supportsSessionIdAssignment } from "../../../shared/types/agentSettings.js";
import type { QueuedSendReceipt } from "../../../shared/types/queuedSend.js";
import {
  buildTerminalSendCommandReceipt,
  MAX_ECHOED_COMMAND_CHARS,
} from "../../../shared/utils/terminalSendCommandResult.js";
import { planChoice } from "../../../shared/utils/terminalChoice.js";
import {
  CHOOSE_SCREEN_LINES,
  keySequence,
  screenChangedField,
  SEND_KEYS_GAP_MS,
  SEND_KEYS_SCREEN_LINES,
  SEND_KEYS_SETTLE_MS,
} from "../../../shared/utils/terminalKeys.js";
import {
  foreignInputMoved,
  foreignTypedInputAt,
  typedSinceSettle,
  type PromptInputProvenance,
} from "../../../shared/utils/terminalInputProvenance.js";
import {
  evaluateWakeGate,
  ASSISTANT_SEND_GATE,
  type WakeBlockReason,
  type WakeGateVerdict,
} from "../../../shared/utils/terminalWakeGate.js";
import {
  helpOwnershipPrincipal,
  principalOwnerKey,
  relayOwnershipPrincipal,
} from "../mcp-server/resourceOwnership.js";
import type { McpHostPreview } from "../../../shared/types/ipc/mcpServer.js";
import type {
  ForgetKeptLaneOutcome,
  HelpSessionStartedBy,
  KeptLane,
  KeptLaneIdentity,
  LaneResumeClaim,
  RunningLane,
  RunningLaneSession,
} from "../HelpSessionService.js";
import type { PtyClient } from "../PtyClient.js";
import { observeExactAgentResume } from "../pty/exactAgentResume.js";
import type {
  AssistantLaunchRefusal,
  AssistantLaunchRequest,
  AssistantLaunchResult,
} from "./assistantLaunch.js";
import type { WhenBusy } from "./GlobalWorkerSteer.js";
import {
  describeEarlierHeld,
  HoldRefusedError,
  meetsHeld,
  QUESTION_BEFORE_HELD,
  type HeldSendQueue,
  type WorkerSteerQueue,
} from "./WorkerSteerQueue.js";

/**
 * An assistant addressing another (#13496), as main established it from the
 * caller's own session and never from anything it sent: one of this
 * machine's help sessions, or another machine's assistant reaching this one
 * through its Shell's `host.call`. Either reaches only the assistants of the
 * project its session works in.
 */
export type AssistantCaller =
  | { kind: "local"; helpSessionId: string; projectId: string; machineName: string }
  | {
      kind: "relay";
      senderId: string;
      linkSessionId: string;
      helpSessionId: string;
      projectId: string;
      /** The Shell's machine name from its handshake: display only. */
      machineName: string;
    };

/**
 * A running assistant a caller named: another of its project's, or this
 * machine's global Assistant (#16410), which a project's own assistant on
 * this machine may send to and read the status of, and nothing else.
 */
export interface AssistantTarget {
  /** `global-peer`: another global session, as one global session reaches it (#18280). */
  scope: "project" | "global" | "global-peer";
  projectId: string;
  slot: number;
  sessionId: string;
  terminalId: string;
  attached: boolean;
  startedBy?: HelpSessionStartedBy;
}

/** The pty-host record fields the control reads. */
export interface AssistantTerminalRecord {
  detectedAgentId?: AgentId;
  everDetectedAgent?: boolean;
  launchAgentId?: string;
  cwd?: string;
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  lastStateChange?: number;
  usageLimitObservedAt?: number;
  lastTypedInputAt?: number;
  lastOwnedInput?: { owner: string; at: number };
  lastForeignInputAt?: number;
  isExited?: boolean;
  hasPty?: boolean;
  isTrashed?: boolean;
  lastHandback?: TerminalHandback;
  hasPendingSubmission?: boolean;
  /** The run identity a held send is checked against before it is typed (#16620). */
  agentIncarnation?: number;
  agentSessionId?: string;
  worktreeId?: string;
  lastOwnedPromptInput?: { owner: string; at: number };
  lastForeignPromptInputAt?: number;
  /** The same two, leaving out prompts an assistant had held for the agent (#18554). */
  unheldPromptInput?: PromptInputProvenance;
  /** Its run hasn't yet been seen at its own input row (#18014). */
  promptUnseen?: boolean;
}

/**
 * What a send asks of an assistant mid-turn (#16620): held on the queue a
 * worker's send waits on, typed at its next prompt.
 */
export interface AssistantWhenBusy extends WhenBusy {
  /**
   * Asked right before the held line is written, long after the call: the
   * drive rule the call answered to, without its MCP session, which closes
   * when idle while the assistant that queued it carries on. Null while it
   * may go ahead.
   */
  authorize(): { code: string; message: string } | null;
}

export interface AssistantTerminalControlDeps {
  listRunningLanes(): RunningLane[];
  getRunningLaneSession(projectId: string, slot: number): RunningLaneSession | null;
  getTerminal(terminalId: string): Promise<AssistantTerminalRecord | null>;
  getLiveGeneration(terminalId: string): number | null;
  serializedState(
    terminalId: string,
    options?: { tailRows: number }
  ): Promise<{ data: string; partial?: true } | null>;
  /** Under the strict settled-prompt guard, so the lane admits it only while the gate still holds. */
  /**
   * `promptAsWritten` is the brief before its provenance stamp and handback
   * instruction, for the run's first-prompt record (#15521). `promptOwner`
   * files the line as the sender's prompt input (#16620), so a send another
   * caller holds for the same assistant drops on it, and the sender's own doesn't.
   */
  submit(
    terminalId: string,
    text: string,
    submissionToken: string,
    handbackCode: string | undefined,
    promptAsWritten: string,
    promptOwner: string
  ): void;
  /** `inputOwner` files the keys under the caller in the pty host (#16094). */
  doubleEscape(terminalId: string, inputOwner: string): void;
  /** Raw bytes, as a person's keystrokes arrive, filed under `inputOwner`. */
  write(terminalId: string, data: string, inputOwner: string): void;
  launch(request: AssistantLaunchRequest): Promise<AssistantLaunchResult>;
  /** The project's stopped lanes keeping a conversation (#16763), running ones included. */
  keptLanes(projectId: string): KeptLane[];
  /** `HelpSessionService.claimLaneResume`: one resume of a kept lane at a time. */
  claimLaneResume(projectId: string, slot: number): Promise<LaneResumeClaim>;
  /** `HelpSessionService.forgetKeptLane`: clears a stopped lane's pointer while it still names `expected`. */
  forgetKeptLane(
    projectId: string,
    slot: number,
    expected: KeptLaneIdentity
  ): Promise<ForgetKeptLaneOutcome>;
  /** A project's name as its person set it, for the stamp on a message to the global (#16410). */
  projectName(projectId: string): string | null;
  /** Ends the session, which kills its PTY. */
  revoke(sessionId: string): Promise<void>;
  /** Where a send for a mid-turn assistant is held (#16620); absent or null, none is. */
  queue?: () => HeldSendQueue | null;
  /**
   * The global assistant session that coordinates (#18143): the one a
   * project's assistant reaches, and which side each global session is on
   * (#18280). Absent, the first running session is.
   */
  globalCoordinatorSlot?: () => number;
  /**
   * Whether a run's CLI still has to be served Daintree's tools (#18553): it
   * can draw its prompt well before that, a resumed one especially. Absent, no
   * run waits for them.
   */
  awaitsTools?: (sessionId: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The reply a screen shows, ending at the handback marker observed when there is one. */
  extractReply(
    serialized: string,
    lines: number,
    endAt: { message: string | null } | false,
    /** A first cut in characters; the read fits the result to its byte budget after. */
    maxChars: number,
    /** The agent whose suggested next prompt the reply marks (#16189). */
    agentId?: string | null
  ): { reply: { text: string; truncated: boolean } | null; reachedHandback: boolean };
}

/** A refusal an assistant tool or target answers with: fixed words, never a screen's. */
export class AssistantTargetError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "AssistantTargetError";
  }
}

/** How long a started assistant gets, once its screen is ready, to settle where a send is admitted. */
const START_SETTLE_WAIT_MS = 20_000;
const START_SETTLE_POLL_MS = 250;
/**
 * How long a send waits for the assistant's tools before it is refused. Kept
 * well inside the budget a relayed call or a `waitForReply` gives the send.
 */
const TOOLS_WAIT_MS = 10_000;
const TOOLS_POLL_MS = 250;
const TOOLS_NOT_READY_MESSAGE =
  "The assistant hasn't connected to its Daintree tools yet, so it would answer without them. Nothing was sent; send again shortly. If it keeps being refused, its connection isn't coming back: restart that assistant.";
/** What a started assistant's screen can show that no amount of waiting clears. */
const WAITING_WONT_CLEAR: ReadonlySet<WakeBlockReason> = new Set(["approval", "error"]);

/** A read that gives up, as unread, once `ms` pass; the timer never outlives it. */
function readWithin<T>(read: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([read.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** Rows the reply read quotes at most. */
const REPLY_READ_LINES = 400;
/** Rows of screen searched for a reply. */
const REPLY_SEARCH_ROWS = 500;

/** Bytes `text` costs as a JSON string's contents. */
function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

/** The newest end of `text` that costs at most `maxBytes` once JSON-escaped. */
function newestWithinEscapedBytes(text: string, maxBytes: number): string {
  if (escapedBytes(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  // The shortest cut from the front that fits, found by halving.
  while (low < high) {
    const mid = (low + high) >> 1;
    if (escapedBytes(text.slice(mid)) <= maxBytes) high = mid;
    else low = mid + 1;
  }
  let start = low;
  // Never start on the second half of a surrogate pair.
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

/**
 * Whose keys a caller's are to the pty host (#16094): the owner key its
 * session's ownership is held under, which outlives its MCP and link sessions.
 */
function inputOwnerOf(caller: AssistantCaller): string {
  return principalOwnerKey(
    caller.kind === "local"
      ? helpOwnershipPrincipal(caller.helpSessionId)
      : relayOwnershipPrincipal(caller.senderId, caller.helpSessionId)
  );
}

function startedByCaller(caller: AssistantCaller): HelpSessionStartedBy {
  return caller.kind === "local"
    ? { kind: "local", askingHelpSessionId: caller.helpSessionId }
    : {
        kind: "relay",
        senderId: caller.senderId,
        linkSessionId: caller.linkSessionId,
        askingHelpSessionId: caller.helpSessionId,
      };
}

/**
 * Whether `caller` started this run. Another machine's assistant is the same
 * one across link sessions: its sender and help session, never the link it
 * happened to come over.
 */
export function wasStartedBy(target: AssistantTarget, caller: AssistantCaller): boolean {
  const startedBy = target.startedBy;
  // A schedule's run, or a lane an update restart resumed, was asked for by no
  // assistant (#16169, #16753).
  if (
    startedBy === undefined ||
    startedBy.kind === "schedule" ||
    startedBy.kind === "update-restart"
  ) {
    return false;
  }
  if (startedBy.kind !== caller.kind) return false;
  if (startedBy.askingHelpSessionId !== caller.helpSessionId) return false;
  return (
    startedBy.kind === "local" ||
    (caller.kind === "relay" && startedBy.senderId === caller.senderId)
  );
}

/**
 * Whether `caller` may address this machine's global Assistant (#16410): a
 * project's own assistant here, and nobody else. Another machine's assistant
 * reaches this one through `host.call` and has its own machine's global, and
 * the global never addresses itself.
 */
function reachesGlobal(caller: AssistantCaller): boolean {
  return caller.kind === "local" && !isGlobalAssistantId(caller.projectId);
}

function startRefusalMessage(
  reason: AssistantLaunchRefusal,
  slot: number | undefined,
  keptSlot?: number
): string {
  // The attempt may have left the lane's pointer (#18497): say where, and how to let it go.
  if (reason === "launch-failed" && keptSlot !== undefined) {
    return `The start in slot ${keptSlot} couldn't be confirmed, and it may have left the slot kept. If 'assistant.list' shows slot ${keptSlot} under keptSlots and that entry holds nothing worth keeping, 'assistant.forget' {"slot":${keptSlot}} frees it once the person confirms; they can also close it from the Assistant panel.`;
  }
  switch (reason) {
    case "no-project":
      return "This machine has no such project. Nothing was started.";
    case "no-slot":
      return slot !== undefined
        ? `Slot ${slot} already runs an assistant. Nothing was started; use it, or start in another slot.`
        : `No slot of this project is free: each runs an assistant or keeps a stopped conversation. Nothing was started; use a running one, or reopen a kept one with 'assistant.resume'.`;
    case "kept":
      return `Slot ${slot} keeps a stopped conversation. Nothing was started; reopen it with 'assistant.resume', or start in a vacant slot from 'assistant.list'.`;
    case "preset-missing":
      return "The preset chosen for this project's assistant no longer exists. Nothing was started; the person can choose another in Settings > Daintree Assistant.";
    case "preset-unread":
      return "The assistant's preset couldn't be read. Nothing was started; try again shortly.";
    default:
      return "The assistant couldn't be started here, or that agent can't run as one. Nothing is running for it.";
  }
}

const RESUME_CLAIM_REFUSALS: Record<
  Exclude<LaneResumeClaim["status"], "claimed">,
  (slot: number) => string
> = {
  none: (slot) =>
    `Slot ${slot} keeps no conversation to resume. Nothing was started; 'assistant.list' names the kept slots.`,
  occupied: (slot) =>
    `Slot ${slot} already runs an assistant. Nothing was started; 'assistant.list' gives its terminal.`,
  resuming: (slot) =>
    `Slot ${slot} is already being resumed. Nothing more was started; list the assistants again shortly.`,
};

function resumeRefusalMessage(
  reason: AssistantLaunchRefusal,
  slot: number,
  agentId: string
): string {
  switch (reason) {
    case "no-project":
      return "This machine has no such project. Nothing was started.";
    case "no-slot":
      return `Slot ${slot} was taken while it was being resumed. Nothing more was started; 'assistant.list' shows what runs there.`;
    case "agent-unavailable":
      return `Slot ${slot}'s agent, ${agentId}, can't start here with no window. Nothing was started, and its conversation was left as it was.`;
    case "folder-moved":
      return `Slot ${slot}'s conversation ran in a folder its lane no longer uses, so it can't be reopened there. Nothing was started, and its conversation was left as it was.`;
    case "withdrawn":
      return `Slot ${slot}'s conversation was cleared while it was being resumed. Nothing is running for it.`;
    case "conversation-missing":
      return `${getAgentDisplayTitle(agentId)}'s own session store has no conversation under the id slot ${slot} recorded, so it can't be reopened. Nothing was started. To start new in that slot, 'assistant.forget' {"slot":${slot}} frees it once the person confirms, then 'assistant.start'.`;
    case "preset-missing":
      return `The preset or account slot ${slot}'s conversation ran on no longer exists, so it can't be reopened on the backend it used. Nothing was started, and its conversation was left as it was.`;
    case "preset-unread":
      return `What slot ${slot}'s conversation ran on couldn't be read. Nothing was started, and its conversation was left as it was; try again shortly.`;
    default:
      return `Slot ${slot}'s conversation couldn't be reopened. Nothing is running for it.`;
  }
}

const FORGET_REFUSALS: Record<
  Extract<ForgetKeptLaneOutcome, { status: "refused" }>["reason"],
  (slot: number) => string
> = {
  none: (slot) =>
    `Slot ${slot} keeps no conversation. Nothing was forgotten; 'assistant.list' names the kept slots.`,
  running: (slot) =>
    `Slot ${slot} runs an assistant now. Nothing was forgotten; only a stopped slot's conversation can be.`,
  busy: (slot) =>
    `Slot ${slot}'s conversation is being resumed or saved. Nothing was forgotten; list the assistants again shortly.`,
  changed: (slot) =>
    `Slot ${slot} keeps another conversation than the one put to the person. Nothing was forgotten; list the assistants again.`,
};

/** When a kept conversation was last recorded, as the person reads it in the confirm. */
function capturedAtLabel(capturedAt: number): string {
  return new Date(capturedAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

const GLOBAL_SEND_ONLY_MESSAGE =
  "The global Assistant is the person's own conversation, so a project's assistant may only send to it and read its status. Nothing was done.";

const GLOBAL_PEER_SEND_ONLY_MESSAGE =
  "Another global session takes a plain send from this one, held for its next prompt when it is mid-turn, nothing else: no keys, interrupt, close, read or handback. Nothing was done.";

const OWN_KEYS_HELD_MESSAGE =
  "The only input at the assistant's prompt since it settled is keys you sent, which can leave text there. Nothing was sent; send once it has settled again.";

/** Refuses everything but a send at a global session, whatever path reached here. */
function requireProjectScope(target: AssistantTarget): void {
  if (target.scope !== "project") {
    throw new AssistantTargetError(
      ASSISTANT_TARGET_REFUSALS.globalSendOnly,
      target.scope === "global" ? GLOBAL_SEND_ONLY_MESSAGE : GLOBAL_PEER_SEND_ONLY_MESSAGE
    );
  }
}

function busyMessage(
  verdict: Exclude<WakeGateVerdict, { kind: "ready" }>,
  record?: AssistantTerminalRecord
): string {
  switch (verdict.reason) {
    case "working":
      return "The assistant is mid-turn. Nothing was sent; send once it is waiting at its prompt.";
    case "typing":
      return "Someone has typed into the assistant's prompt since it settled. Nothing was sent, so their draft stays; send once it has settled again.";
    case "approval":
    case "question":
      return "The assistant is waiting on a dialog in its pane that only a person can answer. Nothing was sent.";
    case "error":
      return "The assistant stopped on an error. Nothing was sent.";
    case "no-agent":
      return "The assistant's agent isn't running. Nothing was sent.";
    case "not-at-prompt":
      // Its state reads as a prompt, printed beside this, so say what is missing (#18315).
      if (record?.promptUnseen === true && record.agentState === "waiting") {
        return "The assistant hasn't been seen at its own input row since its run began. Nothing was sent; send once it has.";
      }
      return "The assistant isn't waiting at its prompt. Nothing was sent; send once it is.";
  }
}

/**
 * Main's side of one assistant addressing another (#13496): finding and
 * starting one, and the agent messaging tools run against one. Every call
 * resolves the target from the caller's own project and this machine's
 * running lanes, so a terminal id from anywhere else is no assistant here.
 */
export class AssistantTerminalControl {
  /** Assistants keys are going into, by terminal: a held send waits until they're in. */
  private readonly writing = new Map<string, number>();

  constructor(private readonly deps: AssistantTerminalControlDeps) {}

  /** Whether `terminalId` is any running assistant on this machine, whoever asks. */
  isAssistantTerminal(terminalId: string): boolean {
    return this.deps
      .listRunningLanes()
      .some(
        (lane) =>
          this.deps.getRunningLaneSession(lane.projectId, lane.slot)?.terminalId === terminalId
      );
  }

  /**
   * The assistant `terminalId` names in the caller's project, other than the
   * caller itself, or this machine's global Assistant for a caller that
   * reaches it; null for anything else.
   */
  resolve(caller: AssistantCaller, terminalId: string): AssistantTarget | null {
    for (const lane of this.deps.listRunningLanes()) {
      const scope = this.scopeOf(caller, lane);
      if (scope === null) continue;
      const running = this.deps.getRunningLaneSession(lane.projectId, lane.slot);
      if (running?.terminalId !== terminalId) continue;
      if (caller.kind === "local" && running.sessionId === caller.helpSessionId) return null;
      return {
        scope,
        projectId: lane.projectId,
        slot: lane.slot,
        sessionId: running.sessionId,
        terminalId,
        attached: lane.attached !== false,
        ...(running.startedBy ? { startedBy: running.startedBy } : {}),
      };
    }
    return null;
  }

  /** Refuses a target no longer running as the caller named it. */
  require(caller: AssistantCaller, terminalId: string): AssistantTarget {
    const target = this.resolve(caller, terminalId);
    if (!target) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.notFound,
        `No assistant in this project runs as terminal '${terminalId}'. List them with 'assistant.list'.`
      );
    }
    return target;
  }

  private scopeOf(
    caller: AssistantCaller,
    lane: RunningLane,
    coordinator: () => number | null = () => this.coordinatorSlot()
  ): AssistantTarget["scope"] | null {
    if (isGlobalAssistantId(lane.projectId)) {
      // A project's assistant reaches only the session that coordinates (#18143),
      // never the person's conversation beside it (#18280).
      if (reachesGlobal(caller)) return lane.slot === coordinator() ? "global" : null;
      // A global session is never a project peer, not even of the other global
      // session (#18142), but the two may message each other (#18280).
      return this.callerGlobalSlot(caller) !== null ? "global-peer" : null;
    }
    return lane.projectId === caller.projectId ? "project" : null;
  }

  /**
   * The global session that coordinates (#18143), read afresh at every call
   * so a handover moves both what a project reaches and each session's side.
   * Absent, the first running session; failing, none, so a project reaches no
   * global session and neither stamps itself the coordinator.
   */
  private coordinatorSlot(): number | null {
    if (this.deps.globalCoordinatorSlot !== undefined) {
      try {
        return this.deps.globalCoordinatorSlot();
      } catch {
        return null;
      }
    }
    let first: number | null = null;
    for (const lane of this.deps.listRunningLanes()) {
      if (!isGlobalAssistantId(lane.projectId)) continue;
      if (this.deps.getRunningLaneSession(lane.projectId, lane.slot) === null) continue;
      if (first === null || lane.slot < first) first = lane.slot;
    }
    return first;
  }

  /** The slot of the running global session `caller` is, by its help session; null for any other caller. */
  private callerGlobalSlot(caller: AssistantCaller): number | null {
    if (caller.kind !== "local" || !isGlobalAssistantId(caller.projectId)) return null;
    for (const lane of this.deps.listRunningLanes()) {
      if (!isGlobalAssistantId(lane.projectId)) continue;
      const running = this.deps.getRunningLaneSession(lane.projectId, lane.slot);
      if (running?.sessionId === caller.helpSessionId) return lane.slot;
    }
    return null;
  }

  private globalRoleOf(slot: number): GlobalAssistantRole {
    return slot === this.coordinatorSlot() ? "coordinator" : "conversation";
  }

  /**
   * A global session's listing (#18280, #18322): its own slot and side, and
   * every other running global session in `assistants` with its side, each of
   * which its send reaches. `global` is the coordinator while another session
   * runs it, and for the coordinator its lowest-numbered peer. It has no
   * project, so no project lanes or slots. One reading of coordination covers
   * it all.
   */
  private async listForGlobal(
    caller: AssistantCaller & { kind: "local" }
  ): Promise<AssistantListResult> {
    const coordinator = this.coordinatorSlot();
    const ownSlot = this.callerGlobalSlot(caller);
    let self: AssistantSelf | undefined;
    const peers: AssistantListEntry[] = [];
    for (const lane of this.deps.listRunningLanes()) {
      if (!isGlobalAssistantId(lane.projectId)) continue;
      const running = this.deps.getRunningLaneSession(lane.projectId, lane.slot);
      if (!running) continue;
      const role = lane.slot === coordinator ? "coordinator" : "conversation";
      if (lane.slot !== ownSlot) {
        if (ownSlot === null) continue;
        const entry = await this.listEntryFor(
          {
            scope: "global-peer",
            projectId: lane.projectId,
            slot: lane.slot,
            sessionId: running.sessionId,
            terminalId: running.terminalId,
            attached: lane.attached !== false,
            ...(running.startedBy ? { startedBy: running.startedBy } : {}),
          },
          caller,
          lane.agentId
        );
        if (entry) peers.push({ ...entry, role });
        continue;
      }
      const record = await this.deps.getTerminal(running.terminalId).catch(() => null);
      self = {
        slot: lane.slot,
        agentId: record?.detectedAgentId ?? record?.launchAgentId ?? lane.agentId,
        role,
        ...(await this.resumableField(lane.projectId, lane.slot, running.terminalId, record)),
        ...usageLimitField(record),
      };
    }
    peers.sort((a, b) => a.slot - b.slot);
    // A conversation's `global` is only ever the coordinator, as before (#18280).
    const global =
      peers.find((peer) => peer.role === "coordinator") ??
      (ownSlot !== null && ownSlot === coordinator ? peers[0] : undefined) ??
      null;
    return {
      projectId: caller.projectId,
      ...(self ? { self } : {}),
      assistants: peers,
      vacantSlots: [],
      keptSlots: [],
      global:
        global === null
          ? null
          : {
              terminalId: global.terminalId,
              generation: global.generation,
              agentState: global.agentState,
              ...(global.usageLimitObservedAt !== undefined
                ? { usageLimitObservedAt: global.usageLimitObservedAt }
                : {}),
            },
    };
  }

  async list(caller: AssistantCaller): Promise<AssistantListResult> {
    if (caller.kind === "local" && isGlobalAssistantId(caller.projectId)) {
      return this.listForGlobal(caller);
    }
    const assistants: AssistantListEntry[] = [];
    const occupied = new Set<number>();
    // The session that coordinates (#18143), and none while it isn't running:
    // the other one acts on no worker, so it isn't the global assistant to reach.
    let globalLane: RunningLane | null = null;
    let self: AssistantSelf | undefined;
    // One reading for the whole listing, which awaits between lanes.
    const coordinator = this.coordinatorSlot();
    for (const lane of this.deps.listRunningLanes()) {
      if (lane.projectId !== caller.projectId || isGlobalAssistantId(lane.projectId)) {
        if (this.scopeOf(caller, lane, () => coordinator) === "global") globalLane = lane;
        continue;
      }
      occupied.add(lane.slot);
      const running = this.deps.getRunningLaneSession(lane.projectId, lane.slot);
      if (!running) continue;
      if (caller.kind === "local" && running.sessionId === caller.helpSessionId) {
        const record = await this.deps.getTerminal(running.terminalId).catch(() => null);
        self = {
          slot: lane.slot,
          agentId: record?.detectedAgentId ?? record?.launchAgentId ?? lane.agentId,
          ...(await this.resumableField(lane.projectId, lane.slot, running.terminalId, record)),
          ...usageLimitField(record),
        };
        continue;
      }
      const entry = await this.listEntryFor(
        {
          scope: "project",
          projectId: lane.projectId,
          slot: lane.slot,
          sessionId: running.sessionId,
          terminalId: running.terminalId,
          attached: lane.attached !== false,
          ...(running.startedBy ? { startedBy: running.startedBy } : {}),
        },
        caller,
        lane.agentId
      );
      if (entry) assistants.push(entry);
    }
    assistants.sort((a, b) => a.slot - b.slot);
    // A running lane keeps its pointer too; only a stopped one is kept.
    const keptSlots: KeptAssistantSlot[] = this.deps
      .keptLanes(caller.projectId)
      .filter((lane) => !occupied.has(lane.slot))
      .map(({ slot, agentId, agentSessionId, capturedAt }) => ({
        slot,
        agentId,
        capturedAt,
        hasConversationId: agentSessionId !== "",
      }));
    const kept = new Set(keptSlots.map((lane) => lane.slot));
    const vacantSlots = Array.from({ length: MAX_ASSISTANT_SLOTS }, (_, slot) => slot).filter(
      (slot) => !occupied.has(slot) && !kept.has(slot)
    );
    const global = globalLane === null ? null : await this.globalEntryFor(globalLane);
    return {
      projectId: caller.projectId,
      ...(self ? { self } : {}),
      assistants,
      vacantSlots,
      keptSlots,
      global,
    };
  }

  /** The global Assistant's lane as a listing shows it; null while its run has no generation. */
  private async globalEntryFor(lane: RunningLane): Promise<GlobalAssistantEntry | null> {
    const running = this.deps.getRunningLaneSession(lane.projectId, lane.slot);
    if (!running) return null;
    const generation = this.deps.getLiveGeneration(running.terminalId);
    if (generation === null) return null;
    const record = await this.deps.getTerminal(running.terminalId).catch(() => null);
    return {
      terminalId: running.terminalId,
      generation,
      agentState: record?.agentState ?? null,
      ...usageLimitField(record),
    };
  }

  async start(caller: AssistantCaller, args: AssistantStartArgs): Promise<AssistantStartResult> {
    const result = await this.deps.launch({
      projectId: caller.projectId,
      ...(args.slot !== undefined ? { slot: args.slot } : {}),
      ...(args.agentId !== undefined ? { agentId: args.agentId } : {}),
      startedBy: startedByCaller(caller),
      // A start never replaces the conversation a stopped lane keeps (#16763).
      preserveKept: true,
    });
    if (result.status === "refused") {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.startRefused,
        startRefusalMessage(result.reason, args.slot, result.keptSlot)
      );
    }
    return this.started(caller, result);
  }

  /**
   * Reopen the conversation a stopped lane keeps (#16763), with no view, in
   * its own slot, on the agent and in the folder it ran in, through the claim
   * a view's resume takes, so the two never resume one lane at once. Refused,
   * never started fresh, when it can't be: the lane keeps its pointer.
   */
  async resume(caller: AssistantCaller, args: AssistantResumeArgs): Promise<AssistantStartResult> {
    const { slot } = args;
    const claim = await this.deps.claimLaneResume(caller.projectId, slot);
    if (claim.status !== "claimed") {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.resumeRefused,
        RESUME_CLAIM_REFUSALS[claim.status](slot)
      );
    }
    let result: AssistantLaunchResult;
    try {
      if (!claim.agentSessionId) {
        throw new AssistantTargetError(
          ASSISTANT_TARGET_REFUSALS.resumeRefused,
          `Slot ${slot} never recorded its conversation's id, so it can't be reopened. Nothing was started; the person can find it under Resume a past session… in the Assistant panel.`
        );
      }
      result = await this.deps.launch({
        projectId: caller.projectId,
        slot,
        agentId: claim.agentId,
        startedBy: startedByCaller(caller),
        resume: { agentSessionId: claim.agentSessionId, cwd: claim.cwd, claimId: claim.claimId },
        stillWanted: () => claim.holds(),
      });
    } finally {
      await claim.release().catch(() => {});
    }
    if (result.status === "refused") {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.resumeRefused,
        resumeRefusalMessage(result.reason, slot, claim.agentId)
      );
    }
    return this.started(caller, result);
  }

  /**
   * The conversation `assistant.forget` would let go (#18358), read before the
   * person is asked, with what they are shown. Refused when the caller has no
   * project slots, or the slot keeps nothing or runs an assistant.
   */
  keptSlotToForget(
    caller: AssistantCaller,
    args: AssistantForgetArgs
  ): { kept: KeptLane; preview: McpHostPreview } {
    const { slot } = args;
    const refuse = (message: string): never => {
      throw new AssistantTargetError(ASSISTANT_TARGET_REFUSALS.forgetRefused, message);
    };
    if (isGlobalAssistantId(caller.projectId)) {
      refuse("The global Assistant keeps no project slots. Nothing was forgotten.");
    }
    const runs = this.deps
      .listRunningLanes()
      .some((lane) => lane.projectId === caller.projectId && lane.slot === slot);
    if (runs) refuse(FORGET_REFUSALS.running(slot));
    const kept = this.deps.keptLanes(caller.projectId).find((lane) => lane.slot === slot);
    if (!kept) return refuse(FORGET_REFUSALS.none(slot));
    const agent = getAgentDisplayTitle(kept.agentId);
    const lines = [
      `${agent} conversation, last recorded ${capturedAtLabel(kept.capturedAt)}.`,
      kept.agentSessionId === ""
        ? "No conversation id was recorded for it, so it can't be resumed from this slot."
        : `Daintree stops keeping it for this session; ${agent} keeps its own transcript.`,
      "The slot is then free for a new session.",
    ];
    // Named as the person's panel numbers its sessions, from 1.
    return { kept, preview: { subject: `Assistant session ${slot + 1}`, lines } };
  }

  /**
   * Forget the conversation a stopped slot keeps (#18358), once the person has
   * agreed to letting `kept` go: refused, with nothing changed, when the slot
   * has run, been resumed, or come to keep anything else since.
   */
  async forget(
    caller: AssistantCaller,
    args: AssistantForgetArgs,
    kept: KeptLane
  ): Promise<AssistantForgetResult> {
    const { slot } = args;
    const outcome = await this.deps.forgetKeptLane(caller.projectId, slot, {
      agentId: kept.agentId,
      agentSessionId: kept.agentSessionId,
      capturedAt: kept.capturedAt,
      revision: kept.revision,
    });
    if (outcome.status === "refused") {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.forgetRefused,
        FORGET_REFUSALS[outcome.reason](slot)
      );
    }
    return { slot, agentId: kept.agentId, capturedAt: kept.capturedAt };
  }

  /** A run `launch` started, as the assistant listing shows it, once a send would go in. */
  private async started(
    caller: AssistantCaller,
    result: Extract<AssistantLaunchResult, { status: "started" }>
  ): Promise<AssistantStartResult> {
    const lane = this.deps
      .listRunningLanes()
      .find((running) => running.projectId === caller.projectId && running.slot === result.slot);
    const target: AssistantTarget = {
      scope: "project",
      projectId: caller.projectId,
      slot: result.slot,
      sessionId: result.sessionId,
      terminalId: result.terminalId,
      // A view of the project may already have taken it over.
      attached: lane !== undefined && lane.attached !== false,
      startedBy: startedByCaller(caller),
    };
    const settled = result.ready
      ? await this.untilSendAdmitted(result.terminalId, result.sessionId)
      : null;
    const ready = settled === "ready";
    const entry = (await this.entryFor(target, caller, result.agentId)) ?? {
      terminalId: result.terminalId,
      generation: this.deps.getLiveGeneration(result.terminalId) ?? 0,
      slot: result.slot,
      agentId: result.agentId,
      agentState: null,
      waitingReason: null,
      attached: target.attached,
      startedByYou: true,
    };
    return {
      assistant: entry,
      ready,
      notReadyReason: ready ? null : (settled ?? result.notReadyReason ?? "timed-out"),
    };
  }

  /**
   * Ready by its screen is not yet where a send is admitted: the greeting's
   * turn can still be finishing under a prompt the CLI already draws, and a
   * send then is refused as busy. Waits, bounded, for the gate `submit` asks,
   * so a send right after a start goes in. An approval or error on screen
   * won't clear by waiting. Its tools count too (#18553). Each read counts
   * against the same bound.
   */
  private async untilSendAdmitted(
    terminalId: string,
    sessionId: string
  ): Promise<"ready" | NonNullable<AssistantStartResult["notReadyReason"]>> {
    const now = this.deps.now ?? Date.now;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const deadline = now() + START_SETTLE_WAIT_MS;
    let onlyTools = false;
    const expired = () =>
      onlyTools && this.awaitsTools(sessionId) ? "tools-not-ready" : "timed-out";
    for (;;) {
      const left = deadline - now();
      if (left <= 0) return expired();
      const record = await readWithin(this.deps.getTerminal(terminalId), left);
      if (record) {
        const verdict = evaluateWakeGate(record, ASSISTANT_SEND_GATE);
        onlyTools = verdict.kind === "ready" && this.awaitsTools(sessionId);
        if (verdict.kind === "ready" && !onlyTools) return "ready";
        if (verdict.kind === "blocked" && WAITING_WONT_CLEAR.has(verdict.reason)) {
          return verdict.reason === "error" ? "agent-error" : "timed-out";
        }
      }
      if (now() >= deadline) return expired();
      await sleep(START_SETTLE_POLL_MS);
    }
  }

  /**
   * Submit a prompt to an assistant (#13496): to the run `generation` names
   * and no other, stamped with where it came from, and only while it waits at
   * its prompt with nothing typed there since it settled, so a person's draft
   * is never sent along with it or interleaved with it, whichever machine
   * asks. The strict settled-prompt guard closes the gap between that read
   * and the write, mid-turn included, so a second brief sent alongside the
   * first never lands in its turn. Mid-turn with `whenBusy` it is held for
   * the next prompt instead (#16620); refused otherwise. An assistant at its
   * prompt but not yet served its tools is given a moment to get them
   * (#18553), or with `whenBusy` the send is held until it has.
   */
  async submit(
    caller: AssistantCaller,
    target: AssistantTarget,
    request: {
      command: string;
      generation: number | undefined;
      handback: boolean;
      whenBusy?: AssistantWhenBusy;
      /** The call's own cancellation: a send given up on is never typed later. */
      signal?: AbortSignal;
      /** Asked again right before anything is typed; null while the send may go ahead. */
      reauthorize?: () => { code: string; message: string } | null;
      /**
       * When the caller's own wait for the reply runs out, in epoch ms. A
       * prompt held for tools past it would be answered with whatever the
       * screen showed before it was typed, so it is refused instead.
       */
      replyBy?: number;
    }
  ): Promise<ReturnType<typeof buildTerminalSendCommandReceipt> | QueuedSendReceipt> {
    // A held plain send is typed only at the peer's own settled prompt (#18509),
    // so it never meets the person's draft or turn; a handback still would.
    if (target.scope === "global-peer" && request.handback) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.globalSendOnly,
        GLOBAL_PEER_SEND_ONLY_MESSAGE
      );
    }
    this.requireGeneration(caller, target, request.generation);
    const requireWanted = () => {
      if (request.signal?.aborted !== true) return;
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        "The call was cancelled before anything was typed. Nothing was sent."
      );
    };
    const now = this.deps.now ?? Date.now;
    let waitedForTools = false;
    let { record, verdict } = await this.readForSend(target);
    requireWanted();
    if (verdict.kind === "ready" && this.awaitsTools(target.sessionId)) {
      if (request.whenBusy) {
        return this.hold(caller, target, record, request, request.whenBusy, "tools-not-ready");
      }
      waitedForTools = true;
      await this.untilToolsServed(target.sessionId, request);
      ({ record, verdict } = await this.readForSend(target));
    }
    // Only a turn still running is waited out; every other refusal stands.
    const held =
      request.whenBusy && verdict.kind === "ready"
        ? meetsHeld(this.deps.queue?.(), target.terminalId, record)
        : null;
    if (held === "question") {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        `The assistant ${QUESTION_BEFORE_HELD}`
      );
    }
    if (
      request.whenBusy &&
      ((verdict.kind === "hold" && verdict.reason === "working") || held === "turn")
    ) {
      return this.hold(caller, target, record, request, request.whenBusy);
    }
    if (verdict.kind !== "ready") {
      // Keys can leave text in the input that the send's Enter would take along (#16094).
      const ownKeys =
        verdict.reason === "typing" &&
        typedSinceSettle(record, inputOwnerOf(caller)) === "own-keys";
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        `${ownKeys ? OWN_KEYS_HELD_MESSAGE : busyMessage(verdict, record)} (state: ${record.agentState ?? "unknown"}${
          record.waitingReason ? `, ${record.waitingReason}` : ""
        })`
      );
    }
    // The read was async: the run must still be the one the caller named, and
    // one it still reaches, since a handover moves which global session that is.
    this.requireGeneration(caller, target, request.generation);
    // A view taking the assistant over in that time cut its connection again.
    const tooLate = waitedForTools && request.replyBy !== undefined && now() >= request.replyBy;
    if (tooLate || this.awaitsTools(target.sessionId)) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.toolsNotReady,
        TOOLS_NOT_READY_MESSAGE
      );
    }
    requireWanted();
    // Who may change the project can move while the terminal is being read.
    const refusal = request.reauthorize?.() ?? null;
    if (refusal) throw new AssistantTargetError(refusal.code, refusal.message);
    const { text, handbackCode } = this.prepareLine(caller, target, request);
    const submissionToken = randomUUID();
    this.deps.submit(
      target.terminalId,
      text,
      submissionToken,
      handbackCode,
      request.command,
      inputOwnerOf(caller)
    );
    return buildTerminalSendCommandReceipt(target.terminalId, request.command, submissionToken);
  }

  private async readForSend(
    target: AssistantTarget
  ): Promise<{ record: AssistantTerminalRecord; verdict: WakeGateVerdict }> {
    const record = await this.deps.getTerminal(target.terminalId);
    if (!record) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.notFound,
        `Assistant terminal '${target.terminalId}' can't be read right now. Nothing was sent.`
      );
    }
    return { record, verdict: evaluateWakeGate(record, ASSISTANT_SEND_GATE) };
  }

  private awaitsTools(sessionId: string): boolean {
    return this.deps.awaitsTools?.(sessionId) === true;
  }

  /**
   * Waits, bounded, until the run has been served its tools; throws when it
   * hasn't been. A cancelled call stops waiting, and is refused by its caller.
   */
  private async untilToolsServed(
    sessionId: string,
    { signal, replyBy }: { signal?: AbortSignal; replyBy?: number }
  ): Promise<void> {
    const now = this.deps.now ?? Date.now;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const start = now();
    // At most half of what the caller has left, so the reply gets the rest.
    const callersHalf = replyBy === undefined ? TOOLS_WAIT_MS : (replyBy - start) / 2;
    const deadline = start + Math.min(TOOLS_WAIT_MS, callersHalf);
    while (this.awaitsTools(sessionId) && signal?.aborted !== true) {
      if (now() >= deadline) {
        throw new AssistantTargetError(
          ASSISTANT_TARGET_REFUSALS.toolsNotReady,
          TOOLS_NOT_READY_MESSAGE
        );
      }
      await sleep(TOOLS_POLL_MS);
    }
  }

  /**
   * The caller's own running lane, matched by its help session so a slot
   * reused since the call began never lends its identity; null once it ended.
   */
  private callerLane(caller: AssistantCaller & { kind: "local" }): SiblingAssistantLane | null {
    for (const lane of this.deps.listRunningLanes()) {
      if (lane.projectId !== caller.projectId) continue;
      const running = this.deps.getRunningLaneSession(lane.projectId, lane.slot);
      if (running?.sessionId !== caller.helpSessionId) continue;
      return { slot: lane.slot, agentName: getAgentDisplayTitle(lane.agentId) };
    }
    return null;
  }

  /** A global caller's slot and side as it sends, for the peer stamp (#18280). */
  private globalSender(caller: AssistantCaller): GlobalAssistantPeerSender {
    const slot = this.callerGlobalSlot(caller);
    if (slot === null) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.notFound,
        "This global session is no longer running. Nothing was sent."
      );
    }
    return { slot, role: this.globalRoleOf(slot) };
  }

  /** The line a send types: stamped with where it came from, with any handback instruction. */
  private prepareLine(
    caller: AssistantCaller,
    target: AssistantTarget,
    request: { command: string; handback: boolean }
  ): { text: string; handbackCode: string | undefined } {
    // A message up to the global is raised with it, never a brief for it to carry out;
    // one from a sibling lane is a peer's (#18277). Another machine's stays a brief.
    const stamped =
      target.scope === "global-peer"
        ? stampGlobalPeerAssistantPrompt(
            request.command,
            this.globalSender(caller),
            caller.machineName
          )
        : target.scope === "global"
          ? stampUpwardAssistantPrompt(
              request.command,
              this.deps.projectName(caller.projectId) ?? caller.projectId,
              caller.machineName
            )
          : caller.kind === "local"
            ? stampSiblingAssistantPrompt(
                request.command,
                this.callerLane(caller),
                caller.machineName
              )
            : stampAssistantPrompt(request.command, caller.machineName);
    if (!request.handback) return { text: stamped, handbackCode: undefined };
    const handbackCode = mintHandbackCode();
    return { text: appendHandbackInstruction(stamped, handbackCode, "run"), handbackCode };
  }

  /**
   * Hold a send for an assistant mid-turn (#16620), or at its prompt without
   * its tools yet (#18553), on the queue a worker's held send waits on, which
   * asks again right before typing it whether the run is the same, nobody else
   * has put input there since, and it waits at its own prompt rather than a
   * question. Nothing is written here.
   */
  private hold(
    caller: AssistantCaller,
    target: AssistantTarget,
    record: AssistantTerminalRecord,
    request: { command: string; generation: number | undefined; handback: boolean },
    whenBusy: AssistantWhenBusy,
    waitingOn: "working" | "tools-not-ready" = "working"
  ): QueuedSendReceipt {
    const { terminalId } = target;
    const forTools = waitingOn === "tools-not-ready";
    const state = forTools
      ? "The assistant hasn't connected to its Daintree tools yet"
      : "The assistant is mid-turn";
    const busy = (why: string): never => {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        `${why} (state: ${record.agentState ?? "unknown"})`
      );
    };
    const queue = this.deps.queue?.() ?? null;
    if (queue === null) {
      busy(
        `${state}, and this host can't hold a message for it right now. Nothing was sent; ${forTools ? "send again shortly" : "send once it is waiting at its prompt"}.`
      );
    }
    const owner = inputOwnerOf(caller);
    // What would stop an immediate send at its next prompt stops this one now:
    // a draft typed mid-turn is still in the composer when the turn ends.
    if (record.hasPendingSubmission === true) {
      busy("A submission is still being written to the assistant. Nothing was sent.");
    }
    if (record.lastStateChange === undefined) {
      busy(
        "The assistant hasn't been seen settling, so a draft in its prompt can't be ruled out. Nothing was sent."
      );
    }
    const typed = typedSinceSettle(record, owner);
    if (typed === "someone") busy(busyMessage({ kind: "hold", reason: "typing" }));
    if (typed === "own-keys") busy(OWN_KEYS_HELD_MESSAGE);
    // The read was async: the run must still be the one the caller named.
    this.requireGeneration(caller, target, request.generation);
    const { text, handbackCode } = this.prepareLine(caller, target, request);
    // A peer's message is stamped with the side its sender wrote from (#18509),
    // which a handover can swap before it is typed.
    const sentAsSlot = target.scope === "global-peer" ? this.callerGlobalSlot(caller) : null;
    const sentAsRole = sentAsSlot === null ? null : this.globalRoleOf(sentAsSlot);
    let held: ReturnType<WorkerSteerQueue["hold"]>;
    try {
      held = queue!.hold({
        principal: owner,
        projectId: target.projectId,
        terminalId,
        generation: request.generation!,
        run: {
          ...(record.agentIncarnation !== undefined
            ? { agentIncarnation: record.agentIncarnation }
            : {}),
          ...(record.agentSessionId !== undefined ? { agentSessionId: record.agentSessionId } : {}),
          ...(record.worktreeId !== undefined ? { worktreeId: record.worktreeId } : {}),
          // Detection can hand the PTY to another agent without a respawn (#18172).
          ...(record.detectedAgentId !== undefined ? { agentId: record.detectedAgentId } : {}),
          ...record.unheldPromptInput,
        },
        text,
        promptAsWritten: request.command,
        ...(handbackCode !== undefined ? { handbackCode } : {}),
        ttlSeconds: whenBusy.queue.ttlSeconds,
        waitingOn,
        ...(whenBusy.queue.append === true ? { append: true } : {}),
        // Still the session the caller named, and still one it reaches.
        authorize: () => {
          if (this.resolve(caller, terminalId)?.sessionId !== target.sessionId) {
            return {
              code: ASSISTANT_TARGET_REFUSALS.notFound,
              message: "The assistant it was held for is gone.",
            };
          }
          if (sentAsSlot !== null && this.globalRoleOf(sentAsSlot) !== sentAsRole) {
            return {
              code: ASSISTANT_TARGET_REFUSALS.notFound,
              message: "Coordination moved since it was held, so its stamp no longer holds.",
            };
          }
          return whenBusy.authorize();
        },
        isWriting: () => this.writing.has(terminalId),
        ...(whenBusy.takeNotice !== undefined ? { takeNotice: whenBusy.takeNotice } : {}),
        ...(whenBusy.onWritten !== undefined ? { onWritten: whenBusy.onWritten } : {}),
      });
    } catch (error) {
      if (!(error instanceof HoldRefusedError)) throw error;
      const why =
        !forTools && evaluateWakeGate(record, ASSISTANT_SEND_GATE).kind === "ready"
          ? "Held messages are waiting to be typed to the assistant first"
          : state;
      busy(`${why}. ${error.message} Nothing was sent.`);
    }
    return {
      sent: false,
      queued: true,
      terminalId,
      command: request.command.slice(0, MAX_ECHOED_COMMAND_CHARS),
      queuedSendToken: held!.queuedSendToken,
      expiresAt: held!.expiresAt,
      ...(held!.supersededTokens ? { supersededToken: held!.supersededTokens.at(-1) } : {}),
      message: `Held, not sent: it is typed the next time the assistant waits at its own prompt with nothing typed there${forTools ? " and its Daintree tools connected" : ""}, and dropped if anyone else puts a prompt or a draft there, the run changes, or it expires first.${describeEarlierHeld(held!)} Check it with terminal.getStatus and this queuedSendToken; withdraw it with terminal.cancelQueuedSend.`,
    };
  }

  /**
   * Press keys in an assistant (#14548): to the run `generation` names, to
   * answer what its screen asks (an approval, a numbered choice). Unlike a
   * prompt this is admitted while it waits on such a question, but refused,
   * with nothing pressed, once anyone else typed there since its state last
   * changed: a person's draft is never edited or submitted by these keys. The
   * caller's own earlier keys don't count (#16094), and the receipt says so.
   */
  async sendKeys(
    caller: AssistantCaller,
    target: AssistantTarget,
    request: {
      keys: string[] | undefined;
      choose: string | undefined;
      generation: number | undefined;
    }
  ): ReturnType<AssistantTerminalControl["pressKeys"]> {
    requireProjectScope(target);
    // A send held for this assistant waits until the keys are in (#16620),
    // from the reads that plan them on.
    return this.whileWriting(target.terminalId, () => this.pressKeys(caller, target, request));
  }

  private async pressKeys(
    caller: AssistantCaller,
    target: AssistantTarget,
    request: {
      keys: string[] | undefined;
      choose: string | undefined;
      generation: number | undefined;
    }
  ): Promise<{
    terminalId: string;
    keys: string[];
    screen?: string;
    screenChanged?: boolean;
    inputSinceSettle?: "own-keys";
  }> {
    requireProjectScope(target);
    this.requireGeneration(caller, target, request.generation);
    const inputOwner = inputOwnerOf(caller);
    const readScreen = async (lines: number) => {
      const snapshot = await readTailSnapshot(
        (options) => this.deps.serializedState(target.terminalId, options),
        lines
      );
      return snapshot === null ? null : tailCapturedOutput(snapshot.data, lines, true).content;
    };
    // The window read after the keys, read before them too (#16209), and
    // ahead of the record, so the checks below see it as it is after the read.
    const before = await readScreen(SEND_KEYS_SCREEN_LINES).catch(() => null);
    this.requireGeneration(caller, target, request.generation);
    let record = await this.deps.getTerminal(target.terminalId);
    if (!record) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.notFound,
        `Assistant terminal '${target.terminalId}' can't be read right now. Nothing was pressed.`
      );
    }
    this.requireKeysAdmitted(target, record, inputOwner);
    let keys = request.keys;
    if (request.choose !== undefined) {
      const plan = planChoice((await readScreen(CHOOSE_SCREEN_LINES)) ?? "", request.choose);
      if (!plan.ok) {
        throw new AssistantTargetError("VALIDATION_ERROR", `${plan.reason} Nothing was pressed.`);
      }
      keys = plan.keys;
    }
    if (keys === undefined) {
      throw new AssistantTargetError(
        "VALIDATION_ERROR",
        "Pass `choose` or `keys`. Nothing was pressed."
      );
    }
    // The reads were async: the run must still be the one the caller named,
    // and nobody may have typed since, or the Enter would submit their draft.
    this.requireGeneration(caller, target, request.generation);
    if (request.choose !== undefined) {
      const fresh = await this.deps.getTerminal(target.terminalId);
      if (!fresh) {
        throw new AssistantTargetError(
          ASSISTANT_TARGET_REFUSALS.notFound,
          `Assistant terminal '${target.terminalId}' can't be read right now. Nothing was pressed.`
        );
      }
      this.requireKeysAdmitted(target, fresh, inputOwner);
      this.requireGeneration(caller, target, request.generation);
      record = fresh;
    }
    // Read before the first key, never after one: anyone else's input since
    // stops the rest, which our own keys stamping the record no longer hide.
    const foreignBefore = foreignTypedInputAt(record, inputOwner);
    const admittedOver =
      typedSinceSettle(record, inputOwner) === "own-keys"
        ? { inputSinceSettle: "own-keys" as const }
        : {};
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const pressed: string[] = [];
    const stopPartway = (code: string, why: string): never => {
      throw new AssistantTargetError(
        code,
        `${why} ${pressed.length} of ${keys.length} keys were sent (${pressed.join(", ")}); the rest weren't. Read the screen before pressing more, and never resend the whole sequence.`
      );
    };
    for (const [index, key] of keys.entries()) {
      if (index > 0) {
        await sleep(SEND_KEYS_GAP_MS);
        const now = await this.deps.getTerminal(target.terminalId).catch(() => null);
        // Asked after the read, with no await before the write: a run
        // replaced while the read was out must not get the rest.
        try {
          this.requireGeneration(caller, target, request.generation);
        } catch (error) {
          if (!(error instanceof AssistantTargetError)) throw error;
          stopPartway(
            error.code,
            `Assistant terminal '${target.terminalId}' isn't the run that generation named; it was restarted or replaced.`
          );
        }
        if (now === null) {
          stopPartway(
            ASSISTANT_TARGET_REFUSALS.busy,
            `Assistant terminal '${target.terminalId}' can't be read right now.`
          );
        }
        if (foreignInputMoved(now!, inputOwner, foreignBefore)) {
          stopPartway(
            ASSISTANT_TARGET_REFUSALS.busy,
            `Someone typed in assistant terminal '${target.terminalId}' while the keys were going in.`
          );
        }
      }
      this.deps.write(target.terminalId, keySequence(key), inputOwner);
      pressed.push(key);
    }
    await sleep(SEND_KEYS_SETTLE_MS);
    const screen = await readScreen(SEND_KEYS_SCREEN_LINES).catch(() => null);
    return {
      terminalId: target.terminalId,
      keys,
      ...(screen ? { screen } : {}),
      ...screenChangedField(before, screen),
      ...admittedOver,
    };
  }

  private async whileWriting<T>(terminalId: string, run: () => Promise<T>): Promise<T> {
    this.writing.set(terminalId, (this.writing.get(terminalId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (this.writing.get(terminalId) ?? 1) - 1;
      if (left > 0) this.writing.set(terminalId, left);
      else this.writing.delete(terminalId);
    }
  }

  private requireKeysAdmitted(
    target: AssistantTarget,
    record: AssistantTerminalRecord,
    inputOwner: string
  ): void {
    if (record.isExited === true || record.hasPty === false || record.isTrashed === true) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        `Assistant terminal '${target.terminalId}' has no running process to press keys in. Nothing was pressed.`
      );
    }
    if (record.hasPendingSubmission === true) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        `A submission is still being written to assistant terminal '${target.terminalId}'. Nothing was pressed.`
      );
    }
    if (typedSinceSettle(record, inputOwner) === "someone") {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.busy,
        `Someone has typed in assistant terminal '${target.terminalId}' since it last changed state, so keys could edit or submit their draft. Nothing was pressed.`
      );
    }
  }

  /** The double Escape is filed under `caller` (#16094), so it never locks the caller's next keys out. */
  async interrupt(
    caller: AssistantCaller,
    target: AssistantTarget
  ): ReturnType<AssistantTerminalControl["interruptNow"]> {
    requireProjectScope(target);
    // A send held for it never starts the turn this escape was read for (#16620).
    return this.whileWriting(target.terminalId, () => this.interruptNow(caller, target));
  }

  private async interruptNow(
    caller: AssistantCaller,
    target: AssistantTarget
  ): Promise<{
    terminalId: string;
    agentId: string;
    agentStateAtDispatch: string | undefined;
    status: "requested" | "requested-unverified";
  }> {
    requireProjectScope(target);
    const record = await this.deps.getTerminal(target.terminalId);
    const assessment = assessInterruptCandidate(
      record
        ? {
            isPty: true,
            trashed: record.isTrashed === true,
            ...(record.hasPty !== undefined ? { hasPty: record.hasPty } : {}),
            exited: record.isExited === true,
            // Interrupt keys are a built-in capability; a plugin agent has none.
            agentId: isBuiltInAgentId(record.detectedAgentId) ? record.detectedAgentId : undefined,
            ...(record.agentState !== undefined ? { agentState: record.agentState } : {}),
            ...(record.waitingReason !== undefined ? { waitingReason: record.waitingReason } : {}),
          }
        : undefined,
      target.terminalId
    );
    if (!assessment.eligible) {
      throw new AssistantTargetError("VALIDATION_ERROR", assessment.reason);
    }
    this.deps.doubleEscape(target.terminalId, inputOwnerOf(caller));
    return {
      terminalId: target.terminalId,
      agentId: assessment.agentId,
      agentStateAtDispatch: assessment.agentState,
      status: assessment.support === "advertised" ? "requested" : "requested-unverified",
    };
  }

  /** Ends an assistant this caller started, and only that one: its session goes, and its PTY. */
  async close(caller: AssistantCaller, target: AssistantTarget): Promise<{ closedIds: string[] }> {
    requireProjectScope(target);
    if (!wasStartedBy(target, caller)) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.notStarter,
        `Assistant terminal '${target.terminalId}' wasn't started by you, so you can't close it. Only the assistant that started one, or the person, can.`
      );
    }
    await this.deps.revoke(target.sessionId);
    return { closedIds: [target.terminalId] };
  }

  /**
   * An assistant's reply as its pane shows it (#13496), whatever agent it
   * runs: read off the screen, never a transcript, ending at the handback
   * marker for its current prompt when the pty-host saw one. The marker is
   * matched by what it said, so an earlier turn's left on screen never ends
   * the quote. Without one the latest screen is quoted, marked as such.
   * `maxBytes` is measured as the text costs once JSON-escaped, as the
   * transcript read measures its own, and the newest text is kept.
   */
  async readReply(target: AssistantTarget, maxBytes: number): Promise<AgentLastMessageObserved> {
    requireProjectScope(target);
    const record = await this.deps.getTerminal(target.terminalId);
    const handback = record?.lastHandback;
    let snapshot: { data: string } | null;
    try {
      snapshot = await readTailSnapshot(
        (options) => this.deps.serializedState(target.terminalId, options),
        REPLY_SEARCH_ROWS
      );
    } catch {
      snapshot = null;
    }
    const extracted = snapshot
      ? this.deps.extractReply(
          snapshot.data,
          REPLY_READ_LINES,
          handback !== undefined ? { message: handback.message } : false,
          maxBytes,
          record?.detectedAgentId ?? record?.launchAgentId
        )
      : { reply: null, reachedHandback: false };
    let text = extracted.reply?.text ?? "";
    let truncated = extracted.reply?.truncated ?? false;
    let source: AgentLastMessageObserved["source"] = extracted.reachedHandback
      ? "handback"
      : "screen";
    // The marker scrolled away, or the screen couldn't be read: its summary is what is left.
    if (!extracted.reachedHandback && handback !== undefined && handback.message !== null) {
      text = handback.message;
      truncated = handback.truncated === true;
      source = "handback";
    }
    const fitted = newestWithinEscapedBytes(text, maxBytes);
    return { status: "observed", source, text: fitted, truncated: truncated || fitted !== text };
  }

  private requireGeneration(
    caller: AssistantCaller,
    target: AssistantTarget,
    generation: number | undefined
  ): void {
    if (generation === undefined) {
      throw new AssistantTargetError(
        "VALIDATION_ERROR",
        `Sending to an assistant needs its 'generation' from 'assistant.list'. Nothing was sent.`
      );
    }
    const now = this.resolve(caller, target.terminalId);
    const live = this.deps.getLiveGeneration(target.terminalId);
    if (
      now === null ||
      now.sessionId !== target.sessionId ||
      live === null ||
      live !== generation
    ) {
      throw new AssistantTargetError(
        ASSISTANT_TARGET_REFUSALS.restarted,
        `Assistant terminal '${target.terminalId}' isn't the run that generation named; it was restarted or replaced. Nothing was sent. List the assistants again.`
      );
    }
  }

  /** Read from the lane's pointer, which is what a resume of it would open. */
  private async resumableField(
    projectId: string,
    slot: number,
    terminalId: string,
    record: AssistantTerminalRecord | null
  ): Promise<{ resumable?: boolean }> {
    const pointer = this.deps.keptLanes(projectId).find((lane) => lane.slot === slot);
    const resumable = await observeResumable(terminalId, record, pointer?.agentSessionId);
    return resumable === null ? {} : { resumable };
  }

  private async entryFor(
    target: AssistantTarget,
    caller: AssistantCaller,
    laneAgentId: string | null
  ): Promise<AssistantEntry | null> {
    return (await this.readEntry(target, caller, laneAgentId))?.entry ?? null;
  }

  private async listEntryFor(
    target: AssistantTarget,
    caller: AssistantCaller,
    laneAgentId: string | null
  ): Promise<AssistantListEntry | null> {
    const read = await this.readEntry(target, caller, laneAgentId);
    if (!read) return null;
    const { projectId, slot, terminalId } = target;
    return {
      ...read.entry,
      ...(await this.resumableField(projectId, slot, terminalId, read.record)),
    };
  }

  private async readEntry(
    target: AssistantTarget,
    caller: AssistantCaller,
    laneAgentId: string | null
  ): Promise<{ entry: AssistantEntry; record: AssistantTerminalRecord | null } | null> {
    const generation = this.deps.getLiveGeneration(target.terminalId);
    if (generation === null) return null;
    const record = await this.deps.getTerminal(target.terminalId).catch(() => null);
    const agentState = record?.agentState ?? null;
    const entry: AssistantEntry = {
      terminalId: target.terminalId,
      generation,
      slot: target.slot,
      agentId: record?.detectedAgentId ?? record?.launchAgentId ?? laneAgentId,
      agentState,
      waitingReason: agentState === "waiting" ? (record?.waitingReason ?? null) : null,
      ...usageLimitField(record),
      attached: target.attached,
      startedByYou: wasStartedBy(target, caller),
    };
    return { entry, record };
  }
}

/**
 * Whether a resume of the running lane's recorded conversation would find it
 * (#18552): false with no id recorded, or when the agent's store has nothing
 * under it yet; null when that can't be told. An id the CLI itself reported,
 * rather than one Daintree chose, names a conversation it wrote.
 */
async function observeResumable(
  terminalId: string,
  record: AssistantTerminalRecord | null,
  agentSessionId: string | undefined
): Promise<boolean | null> {
  if (agentSessionId === undefined) return null;
  if (agentSessionId === "") return false;
  if (!record) return null;
  if (!supportsSessionIdAssignment(record.launchAgentId)) return true;
  const verdict = await observeExactAgentResume({
    ...record,
    id: terminalId,
    cwd: record.cwd ?? "",
    agentSessionId,
  }).catch(() => null);
  if (!verdict) return null;
  if (verdict.resumesExactly) return true;
  return verdict.reason === "no-transcript" ? false : null;
}

/** The pane's usage-limit sighting (#18511), left out when none is held. */
function usageLimitField(record: AssistantTerminalRecord | null | undefined): {
  usageLimitObservedAt?: number;
} {
  const at = record?.usageLimitObservedAt;
  return at === undefined ? {} : { usageLimitObservedAt: at };
}

/** The control as the app runs it, over the help sessions and the pty-host. */
export function liveAssistantTerminalControl(deps: {
  help: {
    listRunningLanes(): RunningLane[];
    getRunningLaneSession(projectId: string, slot: number): RunningLaneSession | null;
    revokeSession(sessionId: string): Promise<void>;
    listKeptLanes(projectId: string): KeptLane[];
    claimLaneResume(projectId: string, slot: number): Promise<LaneResumeClaim>;
    forgetKeptLane(
      projectId: string,
      slot: number,
      expected: KeptLaneIdentity
    ): Promise<ForgetKeptLaneOutcome>;
  };
  pty: () => PtyClient | null;
  extractReply: AssistantTerminalControlDeps["extractReply"];
  projectName: AssistantTerminalControlDeps["projectName"];
  queue?: AssistantTerminalControlDeps["queue"];
  globalCoordinatorSlot?: AssistantTerminalControlDeps["globalCoordinatorSlot"];
  awaitsTools: NonNullable<AssistantTerminalControlDeps["awaitsTools"]>;
}): AssistantTerminalControl {
  return new AssistantTerminalControl({
    listRunningLanes: () => deps.help.listRunningLanes(),
    getRunningLaneSession: (projectId, slot) => deps.help.getRunningLaneSession(projectId, slot),
    getTerminal: async (terminalId) => (await deps.pty()?.getTerminalAsync(terminalId)) ?? null,
    getLiveGeneration: (terminalId) => deps.pty()?.getLiveGeneration(terminalId) ?? null,
    serializedState: (terminalId, options) =>
      deps.pty()?.getSerializedStateAsync(terminalId, options) ?? Promise.resolve(null),
    submit: (terminalId, text, submissionToken, handbackCode, promptAsWritten, promptOwner) =>
      deps
        .pty()
        ?.submit(
          terminalId,
          text,
          submissionToken,
          handbackCode,
          "settled-prompt-strict",
          undefined,
          promptAsWritten,
          undefined,
          promptOwner
        ),
    doubleEscape: (terminalId, inputOwner) =>
      deps.pty()?.batchDoubleEscape([terminalId], inputOwner),
    write: (terminalId, data, inputOwner) =>
      deps.pty()?.write(terminalId, data, undefined, inputOwner),
    launch: async (request) => {
      const { liveAssistantLaunchDeps, startAssistantWithoutView } =
        await import("./assistantLaunch.js");
      return startAssistantWithoutView(request, await liveAssistantLaunchDeps());
    },
    keptLanes: (projectId) => deps.help.listKeptLanes(projectId),
    claimLaneResume: (projectId, slot) => deps.help.claimLaneResume(projectId, slot),
    forgetKeptLane: (projectId, slot, expected) =>
      deps.help.forgetKeptLane(projectId, slot, expected),
    revoke: (sessionId) => deps.help.revokeSession(sessionId),
    ...(deps.globalCoordinatorSlot !== undefined
      ? { globalCoordinatorSlot: deps.globalCoordinatorSlot }
      : {}),
    awaitsTools: deps.awaitsTools,
    extractReply: deps.extractReply,
    projectName: deps.projectName,
    ...(deps.queue !== undefined ? { queue: deps.queue } : {}),
  });
}
