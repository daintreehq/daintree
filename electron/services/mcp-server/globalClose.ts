import { z } from "zod";
import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import type { ActionError } from "../../../shared/types/actions.js";
import type { McpConfirmationDecision } from "../../../shared/types/ipc/mcpServer.js";
import type { RestoreRecoveryReason } from "../../../shared/types/panel.js";
import { TerminalRestoredSchema } from "../../../shared/types/terminalStatusSchemas.js";
import type { WorktreeLocalWork } from "../../../shared/types/worktreeLocalWork.js";
import { pluralize } from "../../../shared/utils/pluralize.js";
import { worktreeLocalWorkFacts } from "../../../shared/utils/worktreeLocalWork.js";
import type { GlobalLiveCloseTarget } from "../assistants/GlobalWorkerSteer.js";
import type { ViewlessApprovalDecision } from "../viewless/index.js";
import {
  CONFIRMATION_REQUIRED_CODE,
  CONFIRMATION_TIMEOUT_CODE,
  USER_REJECTED_CODE,
} from "./shared.js";

/**
 * The global Assistant closing a finished agent it didn't launch (#16750): the
 * owned close it calls, admitted past the ledger only for that caller, only
 * for an agent whose stop handed its work back or stopped on an error, or a
 * held pane with no process behind it (#18406), and only once the person at
 * its Shell, or for a handback their Daintree confirmations, said yes.
 */
export const GLOBAL_CLOSE_TOOL = "terminal.closeOwned";

/**
 * What the owned close's refusal adds for the global Assistant: a fact about
 * the caller, never the id, so the refusal reads the same for every id that
 * misses and stays no enumeration oracle (#12980).
 */
export const GLOBAL_CLOSE_REFUSAL_NOTE =
  "As the global Assistant you also close a panel you didn't launch: an agent whose stop handed its work back (completed, or waiting at its prompt) or stopped on an error, with nothing typed in its input box, or a panel restore held with no process behind it, once the person says yes, and only while nothing has changed since you asked; anything else is refused like this.";

/**
 * A held agent pane the global Assistant may close though it didn't launch it
 * (#18406): one restore held instead of launching, with no process behind it,
 * as one read of its project's panels saw it. Only the person's own yes closes
 * one: its last state was seen before the hold, maybe mid-turn, and nothing
 * since shows whether anyone means to resume it.
 */
export interface GlobalHeldCloseTarget {
  kind: "held";
  closeClass: "requires-person";
  agentId: string;
  /** The hold's reason, as the pane reports it: a {@link RestoreRecoveryReason}, or a later one. */
  heldReason: string;
  /** When restore rebuilt the pane and held it (epoch ms). */
  restoredAt: number;
  /** The agent state seen before the hold, and when it began; never a verdict on the run. */
  lastSeen?: { agentState: string; at?: number };
  title?: string;
  worktreeId?: string;
}

/** What a global close was asked about: a live run, or a held pane. */
export type GlobalCloseTarget = GlobalLiveCloseTarget | GlobalHeldCloseTarget;

const HeldPanelRowSchema = z.object({
  id: z.string(),
  worktreeId: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  location: z.string().optional(),
  agentId: z.string().nullable().optional(),
  restored: TerminalRestoredSchema.optional(),
});

/**
 * The held pane `terminalId` names in a `terminal.list` answer for the bound
 * project, or null for anything else: no such row, one in the trash, one that
 * isn't held, or one no agent was launched in. Its own listing is the only
 * thing read, so a row reads the same whichever route answered it.
 */
export function heldCloseTargetOf(
  listing: unknown,
  terminalId: string
): GlobalHeldCloseTarget | null {
  if (typeof listing !== "object" || listing === null) return null;
  const terminals = (listing as { terminals?: unknown }).terminals;
  if (!Array.isArray(terminals)) return null;
  const rows = terminals.filter(
    (row): row is { id: unknown } =>
      typeof row === "object" && row !== null && (row as { id?: unknown }).id === terminalId
  );
  // One panel, one row: anything else isn't a pane this can be sure of.
  if (rows.length !== 1) return null;
  const parsed = HeldPanelRowSchema.safeParse(rows[0]);
  if (!parsed.success) return null;
  const row = parsed.data;
  const restored = row.restored;
  if (row.location === "trash" || restored?.disposition !== "held") return null;
  const heldReason = restored.heldReason;
  const agentId = row.agentId;
  if (heldReason === undefined || heldReason.length === 0) return null;
  if (agentId === null || agentId === undefined || agentId.length === 0) return null;
  const title = row.title?.trim();
  return {
    kind: "held",
    closeClass: "requires-person",
    agentId,
    heldReason,
    restoredAt: restored.at,
    ...(restored.lastSeen !== undefined
      ? {
          lastSeen: {
            agentState: restored.lastSeen.agentState,
            ...(restored.lastSeen.at !== undefined ? { at: restored.lastSeen.at } : {}),
          },
        }
      : {}),
    ...(title !== undefined && title.length > 0 ? { title } : {}),
    ...(row.worktreeId !== null && row.worktreeId !== undefined
      ? { worktreeId: row.worktreeId }
      : {}),
  };
}

/**
 * The longest a panel's title runs in the question: every line must stay well
 * inside what the relay carries, with the id and the stop still on it.
 */
const QUESTION_TITLE_MAX_CHARS = 120;

/** What the question calls a panel: its title, clipped, or its agent's name. */
function panelName(target: GlobalCloseTarget, agent: string): string {
  const title = target.title;
  if (title === undefined) return `${agent} agent`;
  return title.length > QUESTION_TITLE_MAX_CHARS
    ? `${title.slice(0, QUESTION_TITLE_MAX_CHARS - 1)}…`
    : title;
}

/**
 * How much of a panel's id the question shows: its head and its tail, so an
 * id of any length keeps every line inside the relay's cap and two long ids
 * that share a start still read apart.
 */
const QUESTION_ID_MAX_CHARS = 200;

function shownId(terminalId: string): string {
  if (terminalId.length <= QUESTION_ID_MAX_CHARS) return terminalId;
  const half = QUESTION_ID_MAX_CHARS / 2;
  return `${terminalId.slice(0, half)}…${terminalId.slice(-(half - 1))}`;
}

function agentName(target: GlobalCloseTarget): string {
  return getEffectiveAgentConfig(target.agentId)?.name ?? target.agentId;
}

// A panel its launcher set to be discarded when its agent exits is
// discarded by a close too: only its view knows which those are.
const TRASH_LINE =
  "A closed panel goes to the trash, where it stays briefly recoverable, unless it was launched to be discarded when its agent exits.";
// A held pane's close may land on its saved layout rather than a window
// (#18406), which has no trash to put it in.
const HELD_TRASH_LINE = `${TRASH_LINE} A held one may instead be removed from its project's saved layout outright, leaving nothing to recover.`;

function trashLine(targets: readonly GlobalCloseTarget[]): string {
  return targets.some((target) => target.kind === "held") ? HELD_TRASH_LINE : TRASH_LINE;
}

const NOT_READ: WorktreeLocalWork = { kind: "not-applicable" };

/**
 * What the question adds of a panel's worktree (#18151): each thing in it that
 * exists only on this machine, or that git couldn't report. Nothing for a
 * worktree that is clean and pushed, or a panel in none.
 */
function worktreeNote(worktree: WorktreeLocalWork): string {
  const facts = worktreeLocalWorkFacts(worktree);
  return facts.length > 0 ? ` — ${facts.join(", ")}` : "";
}

/**
 * Read the worktrees of the panels a question is about, one answer per target
 * in order. Never rejects: a reader that fails or is missing leaves each panel
 * in a worktree unreadable, never clean.
 */
export async function readGlobalCloseWorktrees(
  read:
    | ((
        projectId: string,
        worktreeIds: ReadonlyArray<string | undefined>,
        signal: AbortSignal
      ) => Promise<WorktreeLocalWork[]>)
    | undefined,
  projectId: string,
  targets: ReadonlyArray<Pick<GlobalCloseTarget, "worktreeId">>,
  signal: AbortSignal
): Promise<WorktreeLocalWork[]> {
  const fallback = targets.map(({ worktreeId }): WorktreeLocalWork =>
    worktreeId === undefined ? NOT_READ : { kind: "unreadable" }
  );
  if (read === undefined || targets.every(({ worktreeId }) => worktreeId === undefined)) {
    return fallback;
  }
  try {
    const answers = await read(
      projectId,
      targets.map(({ worktreeId }) => worktreeId),
      signal
    );
    return fallback.map((fallen, index) => answers[index] ?? fallen);
  } catch {
    return fallback;
  }
}

/** The question put to the person at the Shell about one close. */
export function globalCloseQuestion(
  terminalId: string,
  target: GlobalCloseTarget,
  worktree: WorktreeLocalWork = NOT_READ
): { subject: string; lines: string[] } {
  const agent = agentName(target);
  const subject = panelName(target, agent);
  return {
    subject,
    lines: [
      `Panel: ${subject} (${shownId(terminalId)})`,
      `Agent: ${agent}, ${stopOf(target)}${worktreeNote(worktree)}`,
      target.kind === "held"
        ? "It has no process behind it: nothing runs there unless someone resumes it."
        : "Its input box holds nothing typed.",
      trashLine([target]),
    ],
  };
}

/**
 * The question put to the person about a batch of closes, one line per panel
 * it asks about, and how many of the call's own panels close with them.
 */
export function globalCloseBatchQuestion(
  targets: ReadonlyArray<{
    terminalId: string;
    target: GlobalCloseTarget;
    worktree?: WorktreeLocalWork;
  }>,
  ownCount: number
): { subject: string; lines: string[] } {
  return {
    subject: pluralize(targets.length, "agent panel"),
    lines: [
      ...targets.map(({ terminalId, target, worktree }) => {
        const agent = agentName(target);
        return `${panelName(target, agent)} (${shownId(terminalId)}): ${agent}, ${stopOf(target)}${worktreeNote(worktree ?? NOT_READ)}`;
      }),
      batchStateLine(targets.map(({ target }) => target)),
      ...(ownCount > 0
        ? [
            `The call also closes up to ${pluralize(ownCount, "panel")} the assistant launched itself; declining closes nothing.`,
          ]
        : []),
      trashLine(targets.map(({ target }) => target)),
    ],
  };
}

/** What a batch's question says of the panels as a whole, by which kinds it holds. */
function batchStateLine(targets: readonly GlobalCloseTarget[]): string {
  const held = targets.filter((target) => target.kind === "held").length;
  if (held === 0) return "None of their input boxes holds anything typed.";
  if (held === targets.length) return "None of them has a process behind it.";
  return "The held ones have no process behind them, and none of the others' input boxes holds anything typed.";
}

function stopOf(target: GlobalCloseTarget): string {
  if (target.kind === "held") return heldOf(target);
  if (target.closeClass === "requires-person") {
    return "stopped on an error; it may pick up again once that clears, such as a usage limit resetting";
  }
  return target.agentState === "completed" ? "finished its task" : "waiting at its prompt";
}

/** Why restore held a pane, as the question says it (#18406). */
const HELD_WHY: Record<RestoreRecoveryReason, string> = {
  "host-ended-uncleanly": "Daintree ended uncleanly while it ran",
  "held-on-restart": "it was set to be held on restart",
  "held-by-plugin": "the plugin that launched it asked for the hold",
  "resume-deferred": "the Resume agents after restart setting held it",
  "destination-unavailable": "the worktree it was filed under is gone",
  "session-unresolved": "the conversation it was in couldn't be found",
  "sibling-owns-session-id": "another panel resumed its conversation",
  "sibling-owns-resume-latest-slot": "another panel resumed the latest conversation in its folder",
};

/** How much of a reason or state the question shows that it has no words of its own for. */
const QUESTION_WORD_MAX_CHARS = 40;

function clipWord(word: string): string {
  return word.length > QUESTION_WORD_MAX_CHARS
    ? `${word.slice(0, QUESTION_WORD_MAX_CHARS - 1)}…`
    : word;
}

function heldOf(target: GlobalHeldCloseTarget): string {
  const why = Object.hasOwn(HELD_WHY, target.heldReason)
    ? HELD_WHY[target.heldReason as RestoreRecoveryReason]
    : `its hold says ${clipWord(target.heldReason)}`;
  return `held on restart: ${why}; ${lastSeenOf(target.lastSeen)}`;
}

function lastSeenOf(lastSeen: GlobalHeldCloseTarget["lastSeen"]): string {
  if (lastSeen === undefined) return "nothing was recorded of it before the hold";
  const state = `last seen ${clipWord(lastSeen.agentState)}`;
  const at = lastSeen.at;
  if (at === undefined || !Number.isFinite(at)) return `${state} before the hold`;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return `${state} before the hold`;
  const iso = date.toISOString();
  return `${state} since ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Whether a later read still sees what an earlier one was about. A live run:
 * the same incarnation, the same stop, and no input or state change since. A
 * held pane: still held the same way, by the same restore, and still with no
 * process. Anything else means the answer was about something that is no
 * longer there.
 */
export function sameGlobalCloseTarget(
  earlier: GlobalCloseTarget,
  later: GlobalCloseTarget | null
): boolean {
  if (later === null || later.kind !== earlier.kind) return false;
  if (earlier.kind === "held") return sameHeldTarget(earlier, later as GlobalHeldCloseTarget);
  return sameLiveTarget(earlier, later as GlobalLiveCloseTarget);
}

function sameHeldTarget(earlier: GlobalHeldCloseTarget, later: GlobalHeldCloseTarget): boolean {
  return (
    later.agentId === earlier.agentId &&
    later.heldReason === earlier.heldReason &&
    later.restoredAt === earlier.restoredAt &&
    later.lastSeen?.agentState === earlier.lastSeen?.agentState &&
    later.lastSeen?.at === earlier.lastSeen?.at &&
    later.worktreeId === earlier.worktreeId
  );
}

function sameLiveTarget(earlier: GlobalLiveCloseTarget, later: GlobalLiveCloseTarget): boolean {
  return (
    later.generation === earlier.generation &&
    later.closeClass === earlier.closeClass &&
    later.agentId === earlier.agentId &&
    later.agentState === earlier.agentState &&
    later.waitingReason === earlier.waitingReason &&
    later.lastTypedInputAt === earlier.lastTypedInputAt &&
    later.lastStateChange === earlier.lastStateChange &&
    // The worktree the question reported on; its git counts may move meanwhile.
    later.worktreeId === earlier.worktreeId
  );
}

/**
 * One close a batch's question covered (#16750): the run it was about, how it
 * was answered, and until when that answer holds.
 */
export interface GlobalCloseItem {
  target: GlobalCloseTarget;
  settlement: "approved" | "skipped";
  deadline: number;
  /** What the question said of its worktree, returned with the close. */
  worktree: WorktreeLocalWork;
}

/**
 * What a Shell's answer lets the close do, and what the audit says of it. An
 * answer covers the close until `deadline` (this host's clock) and no later.
 */
export type GlobalCloseSettlement =
  | { kind: "approved"; deadline: number }
  | { kind: "skipped"; deadline: number }
  | { kind: "refused"; error: ActionError; decision?: McpConfirmationDecision };

/**
 * Settle a Shell's answer about closing `what`. A skip is the person's Daintree
 * confirmations answering for them, and never answers a close only the person
 * may approve. Nobody answering closes nothing.
 */
export function settleGlobalCloseAnswer(
  answer: ViewlessApprovalDecision,
  personOnly: boolean,
  what: string
): GlobalCloseSettlement {
  switch (answer.decision) {
    case "approved":
      if (answer.authorization !== "skip-preference") {
        return { kind: "approved", deadline: answer.deadline };
      }
      return personOnly ? personOnlyRefusal(what) : { kind: "skipped", deadline: answer.deadline };
    case "rejected":
      return {
        kind: "refused",
        decision: "rejected",
        error: {
          code: USER_REJECTED_CODE,
          message: `The user did not approve closing ${what}. Nothing was closed; don't retry unless the user asks again.`,
        },
      };
    case "timeout":
      return {
        kind: "refused",
        decision: "timeout",
        error: {
          code: CONFIRMATION_TIMEOUT_CODE,
          message: `Nobody answered the question about closing ${what} in time, so nothing was closed.`,
        },
      };
    case "unavailable":
      return unasked(what);
  }
}

/** An approval that ran out before the close could reach the pane. */
export function globalCloseExpired(what: string): ActionError {
  return {
    code: CONFIRMATION_TIMEOUT_CODE,
    message: `The approval for closing ${what} ran out before the close could run, so nothing was closed.`,
  };
}

function personOnlyRefusal(what: string): GlobalCloseSettlement {
  return {
    kind: "refused",
    error: {
      code: CONFIRMATION_REQUIRED_CODE,
      message: `Closing ${what} needs the user's own yes: an agent stopped on an error may pick up again, a held panel may still be resumed, and their confirmations preference covers neither. Nothing was closed.`,
    },
  };
}

function unasked(what: string): GlobalCloseSettlement {
  return {
    kind: "refused",
    error: {
      code: CONFIRMATION_REQUIRED_CODE,
      message: `Closing ${what} needs the user's approval at your Shell, and it couldn't ask them. Nothing was closed.`,
      details: { confirmationChannel: "unavailable" },
    },
  };
}
