import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { AppDialog } from "@/components/ui/AppDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { PilotRunState } from "@/components/Pilot/PilotRunState";
import { pluralize } from "@/lib/pluralize";
import { CANOPY_TRASH_LIMIT } from "@shared/config/trash";
import type {
  CanopyInputLineReading,
  CanopyInputMark,
  CanopyRunTarget,
  CanopyTrashOutcome,
  CanopyWorktreeReading,
} from "@shared/types/ipc/canopy";
import type { WorktreeLocalWork } from "@shared/types/worktreeLocalWork";
import { worktreeLocalWorkFacts } from "@shared/utils/worktreeLocalWork";
import { itemSubject, type CanopyItem } from "./canopyModel";
import {
  BULK_TRASH_DROP_LABEL,
  BULK_TRASH_HOLD_LABEL,
  bulkTrashHold,
  bulkTrashTarget,
  bulkTrashWorktree,
  handedRunBlocked,
  handedRunChange,
  handedRunTyped,
  inputReadingsByRun,
  isWorktreeHold,
  worktreesByRun,
  type BulkTrashDrop,
  type BulkTrashHold,
} from "./canopyBulkTrash";

/** How long the review waits on the hosts' input-line and worktree reads before it stops asking. */
export const BULK_TRASH_CHECK_MS = 5_000;

/** One search result as the review opened on it. */
export interface BulkTrashEntry {
  item: CanopyItem;
  /** The host it runs on, by name, when the panel shows more than the window's own. */
  host: string | null;
  /** The panel's reply holds text for it. */
  replyDraft: boolean;
}

/**
 * Runs the global Assistant handed over (#18494), reviewed in place of a
 * search's results: none ticked, each with a way to its terminal, and any that
 * changes while the review is open left out.
 */
export interface BulkTrashHanded {
  /** Runs it named that the panel doesn't list, so aren't in this review. */
  missing: number;
  /** Each run as the panel lists it now, by its id here. */
  live: ReadonlyMap<string, CanopyItem>;
  goTo?: (item: CanopyItem) => void;
  /**
   * When the person first saw this hand-over: input or a transition after it
   * keeps a run out, even when the review opens again (the panel moving to All
   * hosts as the host list arrives, say).
   */
  openedAt?: number;
  /** What a review of this hand-over had already left out, should it open again. */
  held?: ReadonlyMap<string, BulkTrashDrop>;
  /** Told what's left out each time that grows, to keep across a reopen. */
  onHeld?: (held: ReadonlyMap<string, BulkTrashDrop>) => void;
}

type Phase = "checking" | "review" | "running" | "done";

interface Review {
  holds: ReadonlyMap<string, BulkTrashHold>;
  /** Each run's input line as first read, to hold a later reading against. */
  readings: ReadonlyMap<string, CanopyInputLineReading>;
  /** When the review read the runs, for one no host answered for then. */
  openedAt: number;
  /** Runs whose input line no host answered for. */
  unchecked: ReadonlySet<string>;
  /** What each run's worktree was seen to hold, a run no host answered for as unreadable. */
  worktrees: ReadonlyMap<string, WorktreeLocalWork>;
}

/** What a row says of its run before the trash: why it's held, then what git counted in its worktree. */
function reviewNote(
  review: Review | null,
  runId: string,
  drop: BulkTrashDrop | undefined,
  handed: boolean
): string | null {
  if (drop !== undefined) return BULK_TRASH_DROP_LABEL[drop];
  if (review === null) return null;
  const hold = review.holds.get(runId);
  const worktree = review.worktrees.get(runId);
  const terminal =
    hold !== undefined && !isWorktreeHold(hold)
      ? BULK_TRASH_HOLD_LABEL[hold]
      : review.unchecked.has(runId) || (handed && review.readings.get(runId)?.state === "unknown")
        ? "Its input couldn't be checked"
        : null;
  const parts = [
    ...(terminal !== null ? [terminal] : []),
    ...(worktree !== undefined ? worktreeLocalWorkFacts(worktree) : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The search's results, reviewed before they go to the Trash: each run named
 * with its project, host and observed state, ticked unless something seen
 * says the person may still want it. The results are the ones listed when it
 * opened: a run matching later is not in this review. Handed the global
 * Assistant's picks instead (#18494), nothing starts ticked.
 */
export function CanopyBulkTrashDialog({
  isOpen,
  onClose,
  query,
  entries,
  more,
  readInputLines,
  readWorktrees,
  onTrash,
  restoreFocusTo,
  handed,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** The search the results are for, as typed. */
  query: string;
  entries: readonly BulkTrashEntry[];
  /** Results past the Trash's limit, left out of this review. */
  more: number;
  readInputLines: (targets: CanopyRunTarget[]) => Promise<CanopyInputLineReading[]>;
  readWorktrees: (targets: CanopyRunTarget[]) => Promise<CanopyWorktreeReading[]>;
  /** `unchanged` holds each handed run to the input it was trashed on (#18494). */
  onTrash: (
    items: readonly CanopyItem[],
    unchanged?: ReadonlyMap<string, CanopyInputMark>
  ) => Promise<CanopyTrashOutcome[]>;
  restoreFocusTo?: () => HTMLElement | null;
  handed?: BulkTrashHanded;
}) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [review, setReview] = useState<Review | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());
  const [sentIds, setSentIds] = useState<ReadonlySet<string>>(new Set());
  // Handed runs out of the review for good: once dropped, a run stays out even
  // when what dropped it clears (a question answered elsewhere, say).
  const [heldDrops, setHeldDrops] = useState<ReadonlyMap<string, BulkTrashDrop>>(new Map());
  // Each opening is a generation: an answer for an earlier one changes nothing.
  const generationRef = useRef(0);
  const readEntries = useEffectEvent(() => ({
    entries,
    readInputLines,
    readWorktrees,
    picked: handed !== undefined,
    handedAt: handed?.openedAt,
    handedHeld: handed?.held,
  }));
  // Each run as listed now, read after an await: what changed meanwhile counts too.
  const liveRef = useRef<ReadonlyMap<string, CanopyItem> | undefined>(undefined);
  const heldRef = useRef<ReadonlyMap<string, BulkTrashDrop>>(new Map());
  useLayoutEffect(() => {
    liveRef.current = handed?.live;
    heldRef.current = heldDrops;
  });

  useEffect(() => {
    if (!isOpen) return;
    const generation = ++generationRef.current;
    const {
      entries: shown,
      readInputLines: read,
      readWorktrees: readTrees,
      picked,
      handedAt,
      handedHeld,
    } = readEntries();
    const openedAt = handedAt ?? Date.now();
    setPhase("checking");
    setReview(null);
    setTicked(new Set());
    setFailures(new Map());
    setSentIds(new Set());
    // Onto what this review already holds: the fold may have recorded a drop
    // as this opening committed, and a hand-over opened again brings its own.
    if (handedHeld !== undefined && handedHeld.size > 0) {
      setHeldDrops((current) => new Map([...handedHeld, ...current]));
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), BULK_TRASH_CHECK_MS);
    });
    const targets = shown.map(({ item }) => bulkTrashTarget(item));
    // Each read stops at the same moment, so a slow git read never costs the
    // input lines that did answer, nor the other way round.
    const bounded = <T,>(reading: () => Promise<T>) =>
      Promise.race([
        Promise.resolve()
          .then(reading)
          .catch(() => null),
        timedOut,
      ]);
    void Promise.all([bounded(() => read(targets)), bounded(() => readTrees(targets))]).then(
      ([readings, trees]) => {
        if (generationRef.current !== generation) return;
        const lines = inputReadingsByRun(readings ?? []);
        const answered = worktreesByRun(trees ?? []);
        const holds = new Map<string, BulkTrashHold>();
        const unchecked = new Set<string>();
        const worktrees = new Map<string, WorktreeLocalWork>();
        const ticks = new Set<string>();
        for (const { item, replyDraft } of shown) {
          if (!lines.has(item.runId)) unchecked.add(item.runId);
          const worktree = bulkTrashWorktree(item, answered.get(item.runId));
          worktrees.set(item.runId, worktree);
          const hold = bulkTrashHold(item, lines.get(item.runId)?.state, replyDraft, worktree);
          if (hold === null) ticks.add(item.runId);
          else holds.set(item.runId, hold);
        }
        setReview({ holds, readings: lines, openedAt, unchecked, worktrees });
        // A handed run that took input or moved since the person first saw it,
        // a draft typed while this read ran included, is out from the start.
        if (picked) {
          const early = new Map<string, BulkTrashDrop>();
          for (const reading of lines.values()) {
            if (reading.mark === undefined || reading.state === "typed") continue;
            const drop = handedRunTyped(reading, openedAt);
            if (drop !== null) early.set(reading.runId, drop);
          }
          if (early.size > 0) setHeldDrops((current) => new Map([...early, ...current]));
        }
        // The Assistant picked these, so the person ticks each one themselves.
        setTicked(picked ? new Set() : ticks);
        setPhase("review");
      }
    );
    return () => {
      if (timer !== null) clearTimeout(timer);
      generationRef.current += 1;
      // Cleared as a review closes, never as one opens.
      heldRef.current = new Map();
      setHeldDrops(new Map());
    };
  }, [isOpen]);

  /** Why each handed run is out of the review now, by its id; none for a search's. */
  function dropsOf(typed: ReadonlyMap<string, BulkTrashDrop>): Map<string, BulkTrashDrop> {
    const drops = new Map<string, BulkTrashDrop>();
    if (handed === undefined) return drops;
    for (const { item } of entries) {
      const drop = typed.get(item.runId) ?? handedRunChange(item, handed.live.get(item.runId));
      if (drop !== null) drops.set(item.runId, drop);
    }
    return drops;
  }
  const drops = dropsOf(heldDrops);
  const holdDrops = useEffectEvent(() => {
    if (handed === undefined || phase === "done") return;
    const fresh = [...drops].filter(([runId]) => !heldDrops.has(runId) && !sentIds.has(runId));
    if (fresh.length === 0) return;
    // Seen by a Trash-time read now, before React commits it.
    heldRef.current = new Map([...fresh, ...heldRef.current]);
    setHeldDrops((current) => new Map([...fresh, ...current]));
  });
  // As the render showing the change commits, so a read resolving next sees it.
  useLayoutEffect(() => holdDrops(), [handed?.live, phase]);
  const reportHeld = useEffectEvent((held: ReadonlyMap<string, BulkTrashDrop>) => {
    handed?.onHeld?.(held);
  });
  useEffect(() => {
    if (heldDrops.size > 0) reportHeld(heldDrops);
  }, [heldDrops]);
  // A handed run seen working, asking or typed into, or changed since, can't be ticked.
  const blocked = (runId: string) => {
    if (handed === undefined) return false;
    if (drops.has(runId)) return true;
    const opened = entries.find(({ item }) => item.runId === runId)?.item;
    return opened !== undefined && handedRunBlocked(review?.holds.get(runId), opened);
  };
  const isTicked = (runId: string) => ticked.has(runId) && !blocked(runId);

  const toggle = (runId: string, on: boolean) =>
    setTicked((current) => {
      const next = new Set(current);
      if (on) next.add(runId);
      else next.delete(runId);
      return next;
    });
  const allTicked = entries.length > 0 && ticked.size === entries.length;
  const tickAll = (on: boolean) =>
    setTicked(on ? new Set(entries.map(({ item }) => item.runId)) : new Set());

  const send = (
    chosen: readonly CanopyItem[],
    generation: number,
    unchanged?: ReadonlyMap<string, CanopyInputMark>
  ) => {
    // What went, fixed as sent: a trashed run then leaves the list it was in.
    setSentIds(new Set(chosen.map((item) => item.runId)));
    void onTrash(chosen, unchanged).then((outcomes) => {
      if (generationRef.current !== generation) return;
      const failed = new Map(
        outcomes.flatMap((outcome) =>
          "error" in outcome ? [[outcome.runId, outcome.error] as const] : []
        )
      );
      // All of them went: the panel's undo line says so, and the list shows it.
      if (failed.size === 0) {
        onClose();
        return;
      }
      setFailures(failed);
      setPhase("done");
    });
  };

  /**
   * A handed run goes only if nothing went into its terminal since the review
   * opened, read again now: its screen, and the input its host recorded. Main
   * holds each to the reading it goes on.
   */
  const recheck = (chosen: readonly CanopyItem[], generation: number, opened: Review) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), BULK_TRASH_CHECK_MS);
    });
    void Promise.race([
      Promise.resolve()
        .then(() => readInputLines(chosen.map(bulkTrashTarget)))
        .catch(() => null),
      timedOut,
    ]).then((readings) => {
      if (timer !== null) clearTimeout(timer);
      if (generationRef.current !== generation) return;
      const now = inputReadingsByRun(readings ?? []);
      // As held now: a run dropped while this read waited stays dropped.
      const typed = new Map(heldRef.current);
      for (const item of chosen) {
        const drop = handedRunTyped(now.get(item.runId), opened.openedAt);
        if (drop !== null && !typed.has(item.runId)) typed.set(item.runId, drop);
      }
      setHeldDrops(typed);
      const going = chosen.filter(
        (item) =>
          !typed.has(item.runId) && handedRunChange(item, liveRef.current?.get(item.runId)) === null
      );
      if (going.length === 0) {
        setPhase("review");
        return;
      }
      setTicked(new Set(going.map((item) => item.runId)));
      const marks = new Map<string, CanopyInputMark>();
      for (const item of going) {
        const mark = now.get(item.runId)?.mark;
        if (mark !== undefined) marks.set(item.runId, mark);
      }
      send(going, generation, marks);
    });
  };

  const trash = () => {
    const chosen = entries.filter(({ item }) => isTicked(item.runId)).map(({ item }) => item);
    if (chosen.length === 0) return;
    const generation = generationRef.current;
    setPhase("running");
    if (handed !== undefined && review !== null) recheck(chosen, generation, review);
    else send(chosen, generation);
  };

  const reviewing = phase === "review";
  const sentFixed = phase === "done" || (phase === "running" && sentIds.size > 0);
  const sent = sentFixed ? sentIds.size : entries.filter(({ item }) => isTicked(item.runId)).length;
  const trashedCount = sent - failures.size;

  return (
    <AppDialog
      isOpen={isOpen}
      onClose={onClose}
      dismissible={phase !== "running"}
      size="md"
      zIndex="nested"
      hasPreview
      restoreFocusTo={restoreFocusTo}
      // The rows it was opened from may be among those trashed, so the
      // caller's choice comes first, not the trigger.
      preferRestoreFocusTo={restoreFocusTo !== undefined}
    >
      <AppDialog.Header>
        <AppDialog.Title>
          {handed !== undefined
            ? "Trash agents the Assistant picked?"
            : `Trash results for '${query}'?`}
        </AppDialog.Title>
        <AppDialog.CloseButton />
      </AppDialog.Header>
      <AppDialog.Body className="space-y-3">
        {phase !== "done" && handed !== undefined && (
          <AppDialog.Description>
            Nothing is ticked: look over each agent, and tick the ones to move to the Trash, where
            Restore brings each one back; their worktrees stay. An agent that starts working, asks
            for something, takes input or restarts while this is open is left out.
          </AppDialog.Description>
        )}
        {phase !== "done" && handed === undefined && (
          <AppDialog.Description>
            Ticked agents move to the Trash, where Restore brings each one back; their worktrees
            stay. Agents seen working, with text typed or drafted, or whose worktree has commits on
            no remote (as of the last fetch), uncommitted changes, or couldn't be read, start
            unticked.
          </AppDialog.Description>
        )}
        {phase === "done" && (
          <p role="status" className="text-sm text-text-primary">
            Trashed {trashedCount} of {pluralize(sent, "agent")}. The rest are listed with why.
          </p>
        )}
        {phase !== "done" && handed === undefined && entries.length > 1 && (
          <label className="flex items-center gap-2.5 text-sm text-text-primary">
            <Checkbox
              checked={allTicked ? true : ticked.size > 0 ? "indeterminate" : false}
              onCheckedChange={(state) => tickAll(state === true)}
              disabled={!reviewing}
              data-bulk-trash-all=""
            />
            Select all {entries.length}
          </label>
        )}
        {handed !== undefined && entries.length === 0 && (
          <p className="text-sm text-text-secondary">None of the agents it picked are listed.</p>
        )}
        <ul className="flex flex-col gap-1" data-bulk-trash-runs="">
          {entries.map(({ item, host }) => {
            const hold = review?.holds.get(item.runId);
            // A run sent to the Trash leaves the list: that's no change to report.
            const drop = sentIds.has(item.runId) ? undefined : drops.get(item.runId);
            const failure = failures.get(item.runId);
            const went = phase === "done" && sentIds.has(item.runId) && failure === undefined;
            const where = [item.row.statusLabel, item.workspace.name, host]
              .filter((part) => part !== null && part !== "")
              .join(" · ");
            const note =
              phase === "done"
                ? went
                  ? "Trashed"
                  : failure !== undefined
                    ? `Not trashed: ${failure}`
                    : drop !== undefined
                      ? BULK_TRASH_DROP_LABEL[drop]
                      : "Left out"
                : reviewNote(review, item.runId, drop, handed !== undefined);
            return (
              <li
                key={item.runId}
                data-run-id={item.runId}
                data-hold={hold}
                data-drop={drop}
                className="flex items-start gap-2"
                data-outcome={
                  phase === "done" ? (went ? "trashed" : failure ? "failed" : "left") : undefined
                }
              >
                <label className="flex min-w-0 flex-1 items-start gap-2.5 py-1">
                  <Checkbox
                    className="mt-0.5"
                    checked={sentFixed ? sentIds.has(item.runId) : isTicked(item.runId)}
                    onCheckedChange={(state) => toggle(item.runId, state === true)}
                    disabled={!reviewing || blocked(item.runId)}
                    aria-label={itemSubject(item)}
                  />
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                    <PilotRunState band={item.row.band} agentState={item.row.run.agentState} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm text-text-primary">{itemSubject(item)}</span>
                    <span className="truncate text-xs text-text-secondary">{where}</span>
                    {note !== null && <span className="text-xs text-text-secondary">{note}</span>}
                  </span>
                </label>
                {handed?.goTo !== undefined && phase !== "done" && (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="mt-0.5 shrink-0"
                    onClick={() => handed.goTo?.(item)}
                    aria-label={`Go to terminal: ${itemSubject(item)}`}
                    data-bulk-trash-go-to=""
                  >
                    Go to terminal
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        {handed !== undefined && handed.missing > 0 && phase !== "done" && (
          <p className="text-xs text-text-secondary">
            {pluralize(handed.missing, "more agent")} it picked{" "}
            {handed.missing === 1 ? "isn't" : "aren't"} listed here, so{" "}
            {handed.missing === 1 ? "it stays" : "they stay"} open.
          </p>
        )}
        {more > 0 && phase !== "done" && (
          <p className="text-xs text-text-secondary">
            The Trash holds {CANOPY_TRASH_LIMIT} at a time, so {pluralize(more, "more result")}{" "}
            {more === 1 ? "isn't" : "aren't"} listed. Trash these first.
          </p>
        )}
      </AppDialog.Body>
      <AppDialog.Footer
        hint={phase === "checking" ? "Checking each terminal's input and worktree…" : undefined}
        secondaryAction={{
          label: phase === "done" ? "Close" : "Cancel",
          onClick: onClose,
          disabled: phase === "running",
        }}
        primaryAction={
          phase === "done"
            ? undefined
            : {
                label: `Trash ${pluralize(sent, "agent")}`,
                onClick: trash,
                disabled: !reviewing || sent === 0,
                loading: phase === "running",
              }
        }
      />
    </AppDialog>
  );
}
