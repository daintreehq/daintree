import type {
  CanopyInputLineReading,
  CanopyRunTarget,
  CanopyWorktreeReading,
} from "@shared/types/ipc/canopy";
import type { TerminalInputLineState } from "@shared/types/terminalStatus";
import type { WorktreeLocalWork } from "@shared/types/worktreeLocalWork";
import type { HostId } from "@shared/types/remoteHosts";
import { isolatedComposerScope, makeDraftKey } from "@/lib/draftKey";
import { allHostsKey } from "./canopyAllHosts";
import { itemAnswerAttention, itemQuestionAttention, type CanopyItem } from "./canopyModel";
import { placeOf } from "./canopyInboxPlace";

/**
 * Why a run of a bulk trash starts unticked: something seen that says the
 * person may still want it, never a guess. A suggestion the agent drew in its
 * own input box is not one: nobody typed it.
 */
export type BulkTrashHold =
  | "working"
  | "answer"
  | "question"
  | "typed"
  | "reply"
  | "unpushed"
  | "uncommitted"
  | "unreadable";

/** The holds that come from the run's worktree, whose row says what git counted instead. */
export type BulkTrashWorktreeHold = Extract<
  BulkTrashHold,
  "unpushed" | "uncommitted" | "unreadable"
>;

export const BULK_TRASH_HOLD_LABEL: Record<
  Exclude<BulkTrashHold, BulkTrashWorktreeHold>,
  string
> = {
  working: "Working",
  answer: "Answer needs attention",
  question: "Question open in Decisions",
  typed: "Text typed in its terminal",
  reply: "Reply drafted here",
};

export function isWorktreeHold(hold: BulkTrashHold): hold is BulkTrashWorktreeHold {
  return hold === "unpushed" || hold === "uncommitted" || hold === "unreadable";
}

/**
 * What the review goes on for a run's worktree (#18151): its host's answer,
 * or for a run in a worktree that no answer came back for, unreadable. A run
 * with no worktree has nothing to read.
 */
export function bulkTrashWorktree(
  item: CanopyItem,
  work: WorktreeLocalWork | undefined
): WorktreeLocalWork {
  if (work !== undefined) return work;
  return item.row.run.worktreeId === undefined
    ? { kind: "not-applicable" }
    : { kind: "unreadable" };
}

/** Why the run's worktree holds it back, if it does: work only on this machine, or no answer. */
export function worktreeHold(work: WorktreeLocalWork): BulkTrashWorktreeHold | null {
  if (work.kind === "not-applicable") return null;
  if (work.kind === "unreadable") return "unreadable";
  if (work.unpushedCommits === null || work.unpushedCommits > 0) return "unpushed";
  if (work.changedEntries > 0 || work.hiddenFromStatus > 0) return "uncommitted";
  return null;
}

/**
 * The first thing seen that holds a run back, by the order the person would
 * weigh them. What Decisions holds for the run counts whatever the panel did
 * with it: an unanswered question is never a terminal to trash by default.
 */
export function bulkTrashHold(
  item: CanopyItem,
  inputLine: TerminalInputLineState | undefined,
  replyDraft: boolean,
  worktree: WorktreeLocalWork = { kind: "not-applicable" }
): BulkTrashHold | null {
  const state = item.row.run.agentState;
  if (state === "working" || state === "directing") return "working";
  if (itemAnswerAttention(item) > 0) return "answer";
  if (itemQuestionAttention(item) > 0) return "question";
  if (inputLine === "typed") return "typed";
  if (replyDraft) return "reply";
  return worktreeHold(worktree);
}

/**
 * Whether the panel's reply holds text for this run. A reply is drafted under
 * the name the panel showed the run by when it was written: its own id on its
 * host, or its All hosts key, so both are asked.
 */
export function hasReplyDraft(
  drafts: ReadonlyMap<string, string>,
  item: Pick<CanopyItem, "runId" | "workspaceId">,
  hostId: HostId | null,
  ownHostId: HostId
): boolean {
  const place = placeOf(item, hostId, ownHostId);
  const scope = isolatedComposerScope(place.hostId ?? undefined);
  return [place.runId, allHostsKey(place.hostId ?? ownHostId, place.runId)].some(
    (runId) => (drafts.get(makeDraftKey(runId, scope)) ?? "").trim().length > 0
  );
}

export function bulkTrashTarget(item: CanopyItem): CanopyRunTarget {
  return { runId: item.runId, spawnedAt: item.row.run.spawnedAt };
}

/** The readings as a lookup; a run left out was not read. */
export function inputLinesByRun(
  readings: readonly CanopyInputLineReading[]
): Map<string, TerminalInputLineState> {
  return new Map(readings.map((reading) => [reading.runId, reading.state]));
}

/** The readings as a lookup; a run left out was not answered for. */
export function worktreesByRun(
  readings: readonly CanopyWorktreeReading[]
): Map<string, WorktreeLocalWork> {
  return new Map(readings.map((reading) => [reading.runId, reading.work]));
}

/**
 * Why a run the global Assistant handed over left the review while it was
 * open (#18494): something seen since, never a guess. It stays out of that
 * review, ticked or not, and its pane is left as it is.
 */
export type BulkTrashDrop =
  | "gone"
  | "respawned"
  | "working"
  | "asking"
  | "moved"
  | "typed"
  | "recheck";

export const BULK_TRASH_DROP_LABEL: Record<BulkTrashDrop, string> = {
  gone: "Left out: it's no longer listed",
  respawned: "Left out: its terminal restarted",
  working: "Left out: it started working",
  asking: "Left out: it's waiting on an approval or a question",
  moved: "Left out: its state changed",
  typed: "Left out: something went into its terminal",
  recheck: "Left out: its input couldn't be checked again",
};

/**
 * The holds that keep a handed run out of the review from the start: it was
 * seen working, at an approval or question, or with text in its input box. A
 * worktree's facts, a reply drafted here, or input that couldn't be read are
 * for the person to weigh, so those rows stay theirs to tick.
 */
export function handedRunBlocked(hold: BulkTrashHold | undefined, item: CanopyItem): boolean {
  const waiting = item.row.run.waitingReason;
  return (
    hold === "working" ||
    hold === "answer" ||
    hold === "question" ||
    hold === "typed" ||
    waiting === "approval" ||
    waiting === "question"
  );
}

/**
 * What changed in a handed run since its review opened: a new incarnation, new
 * work, a new approval or question, any state transition, or the run leaving
 * the list. Any transition counts, so a run that worked and stopped again
 * stays out.
 */
export function handedRunChange(
  opened: CanopyItem,
  live: CanopyItem | undefined
): BulkTrashDrop | null {
  if (live === undefined) return "gone";
  const was = opened.row.run;
  const now = live.row.run;
  if (now.spawnedAt !== was.spawnedAt) return "respawned";
  if (now.agentState === "working" || now.agentState === "directing") return "working";
  if (
    (now.waitingReason === "approval" && was.waitingReason !== "approval") ||
    (now.waitingReason === "question" && was.waitingReason !== "question") ||
    itemAnswerAttention(live) > itemAnswerAttention(opened) ||
    itemQuestionAttention(live) > itemQuestionAttention(opened)
  ) {
    return "asking";
  }
  if (now.since !== was.since || now.agentState !== was.agentState) return "moved";
  return null;
}

/**
 * Whether anything went into a handed run's terminal, or its state moved, since
 * its review opened, read again as the person presses Trash: text on its
 * screen, or input, a prompt or a transition its host recorded since, a paste a
 * blank screen can't show included.
 * A run that couldn't be read now stays out. Main holds the run to this same
 * reading as it trashes, so nothing landing after it slips through either.
 */
export function handedRunTyped(
  now: CanopyInputLineReading | undefined,
  openedAt: number
): BulkTrashDrop | null {
  if (now?.mark === undefined) return "recheck";
  if (now.state === "typed") return "typed";
  const { typedAt, promptAt, stateAt } = now.mark;
  if (
    (typedAt !== undefined && typedAt > openedAt) ||
    (promptAt !== undefined && promptAt > openedAt)
  ) {
    return "typed";
  }
  return stateAt !== undefined && stateAt > openedAt ? "moved" : null;
}

/** The readings as a lookup, whole, so a later one can be held against them. */
export function inputReadingsByRun(
  readings: readonly CanopyInputLineReading[]
): Map<string, CanopyInputLineReading> {
  return new Map(readings.map((reading) => [reading.runId, reading]));
}

/**
 * Drops held for a review's runs, moved from one way of naming each run to
 * another: a hand-over's review keeps them by where each run is, since All
 * hosts names the same run with its host in front (#18494).
 */
export function rekeyHeld(
  items: readonly CanopyItem[],
  held: ReadonlyMap<string, BulkTrashDrop>,
  from: (item: CanopyItem) => string,
  to: (item: CanopyItem) => string
): Map<string, BulkTrashDrop> {
  return new Map(
    items.flatMap((item) => {
      const drop = held.get(from(item));
      return drop === undefined ? [] : [[to(item), drop] as const];
    })
  );
}
