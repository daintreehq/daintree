import { randomUUID } from "node:crypto";
import {
  QUEUED_SEND_APPEND_MAX_BYTES,
  QUEUED_SEND_APPEND_MAX_PARTS,
  QUEUED_SEND_TTL_MAX_SECONDS,
  QUEUED_SEND_TTL_MIN_SECONDS,
  type QueuedSendDropReason,
  type QueuedSendRecord,
} from "../../../shared/types/queuedSend.js";
import {
  appendHandbackInstruction,
  withoutHandbackInstruction,
} from "../../../shared/utils/handback.js";
import {
  foreignPromptInputAt,
  foreignPromptInputMoved,
  type PromptInputProvenance,
} from "../../../shared/utils/terminalInputProvenance.js";
import {
  EXACT_PROMPT_GATE,
  evaluateWakeGate,
  type WakeGateSnapshot,
} from "../../../shared/utils/terminalWakeGate.js";
import type {
  LaneWake,
  LaneWakeCheck,
  LaneWakeEvidence,
  LaneWakeOutcome,
  NotifyTerminalInfo,
  OwnPane,
  PendingNotify,
} from "../mcp-server/terminalNotify.js";

/**
 * The run a held prompt is for, as the steer read it when it was queued. Its
 * prompt input is the record's `unheldPromptInput`: a line this queue wrote
 * for another sender is no reason to drop this one (#18554).
 */
export interface HeldRunIdentity extends PromptInputProvenance {
  agentIncarnation?: number;
  agentSessionId?: string;
  worktreeId?: string;
  /**
   * The agent detected in the PTY when it was held (#18172): detection can
   * hand the PTY to another agent without a respawn, which is another run.
   */
  agentId?: string;
}

export interface HoldSteerRequest {
  /** The steering assistant's ownership principal: what a principal holds for a worker is typed as one prompt. */
  principal: string;
  projectId: string;
  terminalId: string;
  generation: number;
  run: HeldRunIdentity;
  /** The line to type: stamped as the Assistant's, with any handback instruction. */
  text: string;
  /** The text as the Assistant wrote it, for the run's first-prompt record. */
  promptAsWritten: string;
  handbackCode?: string;
  ttlSeconds: number;
  /**
   * Join what the principal already holds for the worker (#18554), typed after
   * it as one prompt, rather than replace it. Held alone when nothing is.
   */
  append?: boolean;
  /** What it waits on as it is held, as a status read reports it; `working` when absent. */
  waitingOn?: string;
  /**
   * Asked right before the line is written, long after the call that queued
   * it: everything the call itself was held to but its own MCP session, which
   * may have closed meanwhile. Null while it may go ahead.
   */
  authorize(): { code: string; message: string } | null;
  /** A live steer is writing to the worker now: the held prompt waits its turn. */
  isWriting(): boolean;
  /**
   * Takes the call's `notify`, armed when the call was made, once the prompt
   * is held: completed with the line's token once written, cancelled if it
   * never is. Not called when nothing is held.
   */
  takeNotice?(): PendingNotify | undefined;
  /**
   * Told once the line is written, when the call armed no notice: what the
   * caller's pane heard about the worker's earlier prompt is stale from then.
   */
  onWritten?(): void;
}

export interface HoldSteerResult {
  queuedSendToken: string;
  expiresAt: number;
  /** The sender's own held prompts this one replaced, oldest first. */
  supersededTokens?: readonly string[];
  /** The sender's own held prompts this one is typed after, oldest first. */
  appendedToTokens?: readonly string[];
}

/** Where a send for a busy agent is held. */
export type HeldSendQueue = Pick<WorkerSteerQueue, "hold" | "holds">;

/** What a held send's answer says of the sender's earlier ones; empty when it had none. */
export function describeEarlierHeld(held: HoldSteerResult): string {
  const { supersededTokens: replaced = [], appendedToTokens: joined = [] } = held;
  if (joined.length > 0) {
    return ` It joins your earlier held ${messages(joined)}, typed after ${joined.length === 1 ? "it" : "them"} as one prompt.`;
  }
  if (replaced.length > 0) {
    return ` It replaces your earlier held ${messages(replaced)}, which won't be sent. To add to what is held instead, send with \`whenBusy: "queue-append"\`.`;
  }
  return "";
}

/**
 * How a send that may be held meets what the terminal already holds, its agent
 * waiting (#18554): it waits its `turn` behind it, or, at a `question` the held
 * ones never answer, it can neither wait nor go without dropping them.
 */
export function meetsHeld(
  queue: HeldSendQueue | null | undefined,
  terminalId: string,
  record: WakeGateSnapshot
): "turn" | "question" | null {
  if (queue?.holds(terminalId) !== true) return null;
  return evaluateWakeGate(record, EXACT_PROMPT_GATE).kind === "ready" ? "turn" : "question";
}

export const QUESTION_BEFORE_HELD =
  "waits at a question, and held messages wait for its prompt after it. Nothing was sent. Answer it with `whenBusy` set to `refuse`, which can drop what is held, or let it be answered.";

function messages(tokens: readonly string[]): string {
  return `message${tokens.length === 1 ? "" : "s"} ${tokens.join(", ")}`;
}

export interface WorkerSteerQueueDeps {
  /** Queue on the worker's own notice line, so its notices and this share one writer. */
  enqueueWake(pane: OwnPane, projectId: string, wake: LaneWake): void;
  /** The worker's notice line: the key its own notices are held under. */
  paneFor(terminalId: string): OwnPane;
  getLiveGeneration(terminalId: string): number | null;
  getTerminalProjectId(terminalId: string): string | null;
  now?: () => number;
  newToken?: () => string;
}

/** Thrown when a held prompt can't be taken; nothing is held and nothing replaced. */
export class HoldRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`The message couldn't be held: ${reason}.`);
    this.name = "HoldRefusedError";
  }
}

interface Entry {
  readonly group: Group;
  readonly token: string;
  readonly terminalId: string;
  readonly record: QueuedSendRecord;
  readonly principal: string;
  readonly projectId: string;
  readonly generation: number;
  readonly run: HeldRunIdentity;
  readonly promptBaseline: number | undefined;
  readonly authorize: HoldSteerRequest["authorize"];
  readonly isWriting: HoldSteerRequest["isWriting"];
  readonly onWritten: HoldSteerRequest["onWritten"];
  readonly text: string;
  readonly promptAsWritten: string;
  readonly handbackCode: string | undefined;
  notice?: PendingNotify;
  /** Taken onto a line: from here only the host's record says what became of it. */
  reserved: boolean;
}

/** What a status read needs of a prompt that ended: none of its text is kept. */
type EndedEntry = Pick<Entry, "principal" | "terminalId" | "record">;

/** One sender's held prompts for one worker, typed in order as one line. */
interface Group {
  readonly key: string;
  readonly terminalId: string;
  readonly projectId: string;
  readonly principal: string;
  /** Those not yet ended, in the order they were held. */
  readonly entries: Entry[];
  /** What the last to end came to, for the line's own record once none is left. */
  endedAs: string;
  /** The one wake that may type it. */
  wake: LaneWake | undefined;
}

/** Ended records kept for status reads, oldest forgotten first. */
const MAX_ENDED_RECORDS = 256;
/** Sessions known to have ended, oldest forgotten first: none of them holds anything new. */
const MAX_FENCED_PRINCIPALS = 256;

function clampTtlSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return QUEUED_SEND_TTL_MAX_SECONDS;
  return Math.min(
    QUEUED_SEND_TTL_MAX_SECONDS,
    Math.max(QUEUED_SEND_TTL_MIN_SECONDS, Math.floor(seconds))
  );
}

function pendingKey(principal: string, terminalId: string): string {
  return `${principal}\u0000${terminalId}`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * The line that types `entries`: each as its sender wrote and stamped it, then
 * one handback instruction for them all, since the agent ends its turn once.
 */
function lineOf(entries: readonly Entry[]): NonNullable<LaneWake["steer"]> {
  const handbackCode = entries
    .map((entry) => entry.handbackCode)
    .filter(Boolean)
    .at(-1);
  // Trailing line breaks would each be typed as an Enter, ending the one prompt early.
  const text =
    entries.length === 1
      ? entries[0]!.text
      : entries
          .map(({ text, handbackCode: own }) =>
            (own === undefined ? text : withoutHandbackInstruction(text, own)).replace(
              /[\r\n]+$/,
              ""
            )
          )
          .join("\n\n");
  return {
    text:
      entries.length > 1 && handbackCode !== undefined
        ? appendHandbackInstruction(text, handbackCode, "run")
        : text,
    promptAsWritten: entries.map((entry) => entry.promptAsWritten).join("\n\n"),
    ...(handbackCode !== undefined ? { handbackCode } : {}),
    principal: entries[0]!.principal,
  };
}

/**
 * Prompts the global Assistant asked to deliver the next time a busy worker
 * waits at its own prompt (#16187). Each rides the worker's own notice line
 * as a lane wake, so one writer types into that prompt, and is checked again
 * right before it is typed exactly as an immediate steer is: the same run,
 * nothing typed since the settle, at its own prompt and not at a question,
 * and still allowed there. Someone else's prompt-capable input since it was
 * held drops it rather than holding it, unless that was another held prompt:
 * one sender's never costs another theirs, and each takes a turn of its own
 * (#18554). A sender's own newer prompt replaces its older one unless it asks
 * to join it. Kept in memory only; nothing here outlives the app.
 */
export class WorkerSteerQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Group>();
  private readonly ended = new Map<string, EndedEntry>();
  private readonly fenced = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: WorkerSteerQueueDeps) {}

  hold(request: HoldSteerRequest): HoldSteerResult {
    if (this.disposed) throw new HoldRefusedError("this host is shutting down");
    if (this.fenced.has(request.principal)) {
      throw new HoldRefusedError("the Assistant session that sent it has ended");
    }
    const now = this.now();
    const token = this.deps.newToken?.() ?? randomUUID();
    const expiresAt = now + clampTtlSeconds(request.ttlSeconds) * 1_000;
    const key = pendingKey(request.principal, request.terminalId);
    const previous = this.pending.get(key);
    if (previous !== undefined) this.endOvertaken(previous, request);
    const earlier = previous === undefined ? [] : this.waitingIn(previous);
    const joins = request.append === true && earlier.length > 0;
    const group: Group = joins
      ? previous!
      : {
          key,
          terminalId: request.terminalId,
          projectId: request.projectId,
          principal: request.principal,
          entries: [],
          endedAs: "stopped",
          wake: undefined,
        };
    const entry: Entry = {
      token,
      group,
      text: request.text,
      promptAsWritten: request.promptAsWritten,
      handbackCode: request.handbackCode,
      terminalId: request.terminalId,
      record: {
        status: "queued",
        queuedAt: now,
        expiresAt,
        waitingOn: request.waitingOn ?? "working",
      },
      principal: request.principal,
      projectId: request.projectId,
      generation: request.generation,
      run: request.run,
      promptBaseline: foreignPromptInputAt(request.run, request.principal),
      authorize: request.authorize,
      isWriting: request.isWriting,
      onWritten: request.onWritten,
      reserved: false,
    };
    if (joins) this.requireRoom(earlier, entry);
    this.entries.set(token, entry);
    group.entries.push(entry);
    // The wake it joins keeps the place in line its first prompt took.
    const taken = joins ? this.recheck(group).kind !== "unavailable" : this.offer(group);
    if (!taken || entry.record.status !== "queued") {
      // Ended before it is forgotten, so a wake the engine kept anyway never types it.
      this.end(entry, "dropped", { reason: "stopped" });
      const reason = entry.record.reason;
      this.ended.delete(token);
      throw new HoldRefusedError(
        reason === undefined || reason === "stopped"
          ? "that worker's notice line can't take it right now"
          : `it would be dropped at once (${reason})`
      );
    }
    entry.notice = request.takeNotice?.();
    const answer = { queuedSendToken: token, expiresAt };
    if (joins) {
      const joined = earlier.filter((held) => held.record.status === "queued");
      return joined.length > 0
        ? { ...answer, appendedToTokens: joined.map((held) => held.token) }
        : answer;
    }
    this.pending.set(key, group);
    for (const held of earlier) this.end(held, "superseded", { supersededBy: token });
    return earlier.length > 0
      ? { ...answer, supersededTokens: earlier.map((held) => held.token) }
      : answer;
  }

  /**
   * Whether anyone holds a prompt for the worker that hasn't gone to its line.
   * A send that may be held then is, even at the worker's prompt: written at
   * once it would go ahead of its own sender's, and drop another's.
   */
  holds(terminalId: string): boolean {
    return [...this.pending.values()].some(
      (group) => group.terminalId === terminalId && this.waitingIn(group).length > 0
    );
  }

  /** What became of `token`, for the principal that queued it; null when this host holds no record. */
  status(principal: string, token: string): QueuedSendRecord | null {
    const live = this.entries.get(token);
    const entry = live ?? this.ended.get(token);
    if (entry === undefined || entry.principal !== principal) return null;
    if (live !== undefined) this.expireIfDue(live);
    return { ...entry.record };
  }

  /**
   * Withdraw a held prompt not yet on a line. One already handed to the
   * terminal's lane can't be taken back by itself: its record says how far it got.
   */
  cancel(
    principal: string,
    terminalId: string,
    token: string
  ): { cancelled: boolean; record: QueuedSendRecord } | null {
    const live = this.entries.get(token);
    const entry = live ?? this.ended.get(token);
    if (entry === undefined || entry.principal !== principal || entry.terminalId !== terminalId) {
      return null;
    }
    if (live !== undefined) this.expireIfDue(live);
    if (live === undefined || live.record.status !== "queued" || live.reserved) {
      return { cancelled: false, record: { ...entry.record } };
    }
    this.end(live, "cancelled");
    return { cancelled: true, record: { ...entry.record } };
  }

  /**
   * The Assistant session behind `principal` ended: nothing it held is typed
   * for a successor. `fence` also refuses anything it holds from now on, for
   * an end heard while its calls may still be admitted.
   */
  revokePrincipal(principal: string, options: { fence?: boolean } = {}): void {
    if (options.fence === true) {
      this.fenced.add(principal);
      if (this.fenced.size > MAX_FENCED_PRINCIPALS) {
        this.fenced.delete(this.fenced.values().next().value!);
      }
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.principal !== principal) continue;
      if (entry.record.status === "queued" && !entry.reserved) {
        this.end(entry, "dropped", { reason: "session-gone" });
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of [...this.entries.values()]) {
      if (entry.record.status === "queued" && !entry.reserved) {
        this.end(entry, "dropped", { reason: "stopped" });
      }
    }
  }

  /** What of `group` still waits: not ended, and not already on a line. */
  private waitingIn(group: Group): Entry[] {
    for (const entry of [...group.entries]) this.expireIfDue(entry);
    return group.entries.filter((entry) => !entry.reserved);
  }

  /** End what the reading behind a newer send already shows won't be typed, so its answer never counts on it. */
  private endOvertaken(group: Group, { generation, run }: HoldSteerRequest): void {
    for (const entry of this.waitingIn(group)) {
      const held = entry.run;
      if (
        entry.generation !== generation ||
        held.agentIncarnation !== run.agentIncarnation ||
        (held.agentSessionId !== undefined && held.agentSessionId !== run.agentSessionId) ||
        (held.agentId !== undefined && held.agentId !== run.agentId) ||
        (held.worktreeId ?? "") !== (run.worktreeId ?? "")
      ) {
        this.end(entry, "dropped", { reason: "restarted" });
      } else if (foreignPromptInputMoved(run, entry.principal, entry.promptBaseline)) {
        this.end(entry, "dropped", { reason: "typed" });
      }
    }
  }

  private requireRoom(earlier: readonly Entry[], entry: Entry): void {
    const full =
      earlier.length >= QUEUED_SEND_APPEND_MAX_PARTS
        ? `you already hold ${earlier.length} for this agent, the most one prompt joins`
        : byteLength(lineOf([...earlier, entry]).text) > QUEUED_SEND_APPEND_MAX_BYTES
          ? `joined to what you already hold it would pass ${QUEUED_SEND_APPEND_MAX_BYTES / 1024} KB`
          : null;
    if (full === null) return;
    throw new HoldRefusedError(
      `${full}, and what is held stays (${earlier.map((held) => held.token).join(", ")})`
    );
  }

  /** Put `group` on the worker's notice line for as long as any prompt may wait; false when it can't. */
  private offer(group: Group): boolean {
    let admitting = true;
    let refused = false;
    const current = (): boolean => group.wake === wake;
    const wake: LaneWake = {
      id: group.entries.at(-1)!.token,
      kind: "steer",
      steer: lineOf(group.entries),
      maxPendingMs: QUEUED_SEND_TTL_MAX_SECONDS * 1_000,
      recheck: (info) =>
        current() ? this.recheck(group, info) : { kind: "unavailable", reason: "superseded" },
      beforeType: () => current() && this.beforeType(group, wake),
      report: (outcome, evidence) => {
        if (!current()) return;
        // The engine answers some refusals synchronously, through `report`.
        if (admitting && outcome.kind !== "held") refused = true;
        else this.report(group, outcome, evidence);
      },
    };
    group.wake = wake;
    try {
      this.deps.enqueueWake(this.deps.paneFor(group.terminalId), group.projectId, wake);
    } catch {
      refused = true;
    }
    admitting = false;
    return !refused;
  }

  /** Each prompt answers for itself, so one that can't go leaves the rest waiting. */
  private recheck(group: Group, info?: NotifyTerminalInfo): LaneWakeCheck {
    let verdict: LaneWakeCheck = { kind: "unavailable", reason: group.endedAs };
    for (const entry of [...group.entries]) {
      const check = this.recheckEntry(entry, info);
      if (verdict.kind === "held" || (verdict.kind === "ready" && check.kind !== "held")) continue;
      verdict = check;
    }
    return verdict;
  }

  private recheckEntry(entry: Entry, info?: NotifyTerminalInfo): LaneWakeCheck {
    const { terminalId } = entry;
    if (entry.record.status !== "queued")
      return { kind: "unavailable", reason: entry.record.status };
    const drop = (reason: QueuedSendDropReason): LaneWakeCheck => {
      this.end(entry, "dropped", { reason });
      return { kind: "unavailable", reason };
    };
    if (this.now() >= entry.record.expiresAt) return drop("expired");
    if (this.deps.getTerminalProjectId(terminalId) !== entry.projectId) return drop("target-gone");
    if (this.deps.getLiveGeneration(terminalId) !== entry.generation) return drop("restarted");
    if (info === undefined) return { kind: "ready" };
    if (
      info.isExited === true ||
      info.hasPty === false ||
      info.isTrashed === true ||
      info.isClosing === true ||
      (info.projectId !== undefined && info.projectId !== entry.projectId)
    ) {
      return drop("target-gone");
    }
    const { run } = entry;
    if (
      info.agentIncarnation !== run.agentIncarnation ||
      (info.launchGeneration !== undefined && info.launchGeneration !== entry.generation) ||
      (run.agentSessionId !== undefined && info.agentSessionId !== run.agentSessionId) ||
      (run.agentId !== undefined && info.detectedAgentId !== run.agentId) ||
      (info.worktreeId ?? "") !== (run.worktreeId ?? "")
    ) {
      return drop("restarted");
    }
    // Keys pressed at an approval dialog are no prompt and let it be;
    // anything the agent could have taken as one means the moment it was
    // queued for has passed.
    if (
      foreignPromptInputMoved(info.unheldPromptInput ?? {}, entry.principal, entry.promptBaseline)
    ) {
      return drop("typed");
    }
    if (entry.isWriting()) return this.waiting(entry, "writing");
    // Its own prompt only: an Assistant that never saw a question must not answer it.
    const verdict = evaluateWakeGate(info, EXACT_PROMPT_GATE);
    if (verdict.kind === "ready") return verdict;
    return this.waiting(entry, verdict.reason);
  }

  private waiting(entry: Entry, reason: string): LaneWakeCheck {
    entry.record.waitingOn = reason;
    return { kind: "held", reason };
  }

  private beforeType(group: Group, wake: LaneWake): boolean {
    for (const entry of [...group.entries]) {
      let refusal: { code: string; message: string } | null;
      try {
        refusal = entry.authorize();
      } catch {
        refusal = { code: "EXECUTION_ERROR", message: "unreadable" };
      }
      if (refusal !== null) this.end(entry, "dropped", { reason: "not-allowed" });
    }
    if (group.entries.length === 0) return false;
    for (const entry of group.entries) {
      entry.reserved = true;
      delete entry.record.waitingOn;
    }
    wake.steer = lineOf(group.entries);
    return true;
  }

  private report(group: Group, outcome: LaneWakeOutcome, evidence?: LaneWakeEvidence): void {
    const entries = [...group.entries];
    if (outcome.kind === "held") {
      for (const entry of entries) entry.record.waitingOn = outcome.reason;
      return;
    }
    const reserved = entries.some((entry) => entry.reserved);
    const expired = outcome.kind === "unavailable" && outcome.reason === "expired";
    // The wake's time is its first prompt's at most: one joined since may have some left.
    if (expired && !reserved && (this.waitingIn(group).length === 0 || this.offer(group))) return;
    const submissionToken =
      evidence?.phase === "pty_written" ? evidence.submissionToken : undefined;
    if (outcome.kind === "delivered" && reserved && submissionToken !== undefined) {
      const notices: PendingNotify[] = [];
      const handback = entries.some((entry) => entry.handbackCode !== undefined);
      for (const entry of entries) {
        if (entry.notice !== undefined) notices.push(entry.notice);
        entry.notice = undefined;
        this.end(entry, "delivered", { submissionToken });
      }
      // The pane keeps one notice per worker, so all but the last to ask are already moot.
      for (const notice of notices) {
        notice.complete({ submissionToken, ...(handback ? { handback } : {}) });
      }
      if (notices.length === 0) this.safely(entries.at(-1)?.onWritten);
      return;
    }
    for (const entry of entries) {
      if (reserved || outcome.kind === "ambiguous") {
        this.end(entry, "unconfirmed");
        continue;
      }
      this.end(entry, "dropped", { reason: "stopped" });
    }
  }

  private expireIfDue(entry: Entry): void {
    if (
      entry.record.status === "queued" &&
      !entry.reserved &&
      this.now() >= entry.record.expiresAt
    ) {
      this.end(entry, "dropped", { reason: "expired" });
    }
  }

  private end(
    entry: Entry,
    status: Exclude<QueuedSendRecord["status"], "queued">,
    fields: Partial<QueuedSendRecord> = {}
  ): void {
    if (entry.record.status !== "queued") return;
    Object.assign(entry.record, fields, { status, endedAt: this.now() });
    delete entry.record.waitingOn;
    const { group, token, principal, terminalId, record } = entry;
    this.entries.delete(token);
    this.ended.set(token, { principal, terminalId, record });
    if (this.ended.size > MAX_ENDED_RECORDS) this.ended.delete(this.ended.keys().next().value!);
    group.entries.splice(group.entries.indexOf(entry), 1);
    group.endedAs = status;
    if (group.entries.length === 0 && this.pending.get(group.key) === group) {
      this.pending.delete(group.key);
    }
    // The notice follows the line, so one with no line written has nothing to follow.
    if (status !== "delivered") {
      const notice = entry.notice;
      entry.notice = undefined;
      notice?.cancel();
    }
  }

  private safely(hook: (() => void) | undefined): void {
    try {
      hook?.();
    } catch (err) {
      console.error("[WorkerSteerQueue] A held prompt's follow-up failed:", err);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
