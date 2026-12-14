import { useCallback, useEffect, useMemo, useState } from "react";
import type { RefObject } from "react";
import type {
  CanopyInputMark,
  CanopyReadMark,
  CanopyRunTarget,
  CanopyTrashOutcome,
} from "@shared/types/ipc/canopy";
import type { HostId } from "@shared/types/remoteHosts";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { notify } from "@/lib/notify";
import { pluralize } from "@/lib/pluralize";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import type { AgentSnoozeDurationOption } from "@shared/utils/agentSnoozeDurations";
import { openStoppedAnswers } from "@/components/Decisions/openStoppedAnswers";
import {
  decisionsAttentionHolds,
  itemAnswerAttention,
  itemArchived,
  itemSubject,
  type CanopyItem,
} from "./canopyModel";
import {
  canopyCardDomId,
  type CanopyCardHandle,
  type CanopyCardHandlers,
  type CanopyPaneFocus,
} from "./CanopyCard";
import type { CanopyAnswerActions, CanopyRowMenuActions } from "./CanopyRowMenu";
import {
  hostRefusal,
  refusedOutcomes,
  type CanopyApi,
  type CanopyTerminalApi,
} from "./canopyHostSource";
import { bulkTrashTarget } from "./canopyBulkTrash";
import { useCanopyFrame } from "./canopyFrame";
import { placeOf } from "./canopyInboxPlace";
import { parseAllHostsKey, type AllHostsRoute } from "./canopyAllHosts";

/** The hosts a bulk call left alone, by the names their agents carry in the list. */
function hostNamesOf(items: readonly CanopyItem[], refused: readonly string[]): string {
  const names = refused.map((hostId) => {
    const on = items.find((item) => parseAllHostsKey(item.runId)?.hostId === hostId);
    return on?.workspace.host || hostId;
  });
  return [...new Set(names)].join(", ");
}

/** An error toast whose one recovery is the place the action can be done by hand. */
function failToast(
  title: string,
  error: unknown,
  recovery: { label: string; onClick: () => void } | undefined
) {
  notify({
    type: "error",
    title,
    message: formatErrorMessage(error, "Something went wrong."),
    context: { eventKind: "agent" },
    duration: 6000,
    actions: recovery ? [recovery] : [],
  });
}

interface UndoReservation {
  land: (
    restoreOnce: () => void,
    shown?: { title: string; message: string; partial?: boolean } | { line: string }
  ) => void;
  forget: () => void;
}

/**
 * What the panel does to runs: open, archive, answer, reply, rename, trash,
 * read and refresh, each on the host it was asked of and each held for Z.
 * Where the keyboard goes after one comes from the focus it is handed.
 */
export function useCanopyInboxActions({
  hostId,
  ownHostId,
  api,
  markAllReadReport,
  terminalApi,
  listed,
  focusedItem,
  searchRef,
  detailRef,
  selectNow,
  focusCardNow,
  openPaneNow,
  nextAfter,
  moveOnTarget,
  leavePane,
  showsHost,
  isSelected,
  reserveUndo,
  clearUndo,
  undoReads,
  menuOpenChanged,
  requestRank,
}: {
  /** The other host the panel shows, or null for the window's own. */
  hostId: HostId | null;
  ownHostId: HostId;
  api: CanopyApi;
  /** All hosts only: the bulk mark that also says which hosts didn't answer. */
  markAllReadReport: AllHostsRoute["markAllReadReport"] | null;
  terminalApi: CanopyTerminalApi;
  /** The inbox as listed, filters included. */
  listed: CanopyItem[];
  /** The run the pane shows. */
  focusedItem: CanopyItem | null;
  searchRef: RefObject<HTMLInputElement | null>;
  detailRef: RefObject<CanopyCardHandle | null>;
  selectNow: (runId: string) => void;
  focusCardNow: (runId: string) => void;
  openPaneNow: (runId: string, focus: CanopyPaneFocus) => void;
  nextAfter: (runId: string) => CanopyItem | undefined;
  moveOnTarget: (runId: string) => CanopyItem | undefined;
  leavePane: (item: CanopyItem) => void;
  showsHost: (hostId: HostId | null) => boolean;
  isSelected: (runId: string) => boolean;
  reserveUndo: () => UndoReservation;
  /** An action Z can't take back was done: Z takes nothing back past it. */
  clearUndo: () => void;
  undoReads: (before: CanopyReadMark[], after: CanopyReadMark[]) => void;
  menuOpenChanged: (open: boolean) => void;
  requestRank: () => void;
}) {
  const frame = useCanopyFrame();
  // A deliberate act on a run reads it at once — going to it, a click,
  // answering, replying — through the turn it showed. Merely arriving on it
  // reads it only once it has stayed in front of the user (main's dwell).
  const readNow = useCallback(
    (item: CanopyItem) => {
      if (!item.unread) return;
      safeFireAndForget(
        api.setRead(item.runId, { spawnedAt: item.row.run.spawnedAt }, true, item.readMark?.turn)
      );
    },
    [api]
  );

  const handlers = useMemo<CanopyCardHandlers>(() => {
    const openRun = (item: CanopyItem, newWindow = false) => {
      if (!frame.goToRun) return;
      readNow(item);
      frame.goToRun({ place: placeOf(item, hostId, ownHostId), newWindow });
    };
    // The incarnation on screen, so main refuses a terminal respawned since.
    const target = (item: CanopyItem) => ({ spawnedAt: item.row.run.spawnedAt });
    const goTo = (item: CanopyItem) =>
      frame.goToRun ? { label: "Go to terminal", onClick: () => openRun(item) } : undefined;
    const archive = (item: CanopyItem, expectTurn?: number) =>
      expectTurn === undefined
        ? api.archive(item.runId, target(item))
        : api.archive(item.runId, target(item), expectTurn);
    const unarchive = (item: CanopyItem) => api.unarchive(item.runId, target(item));
    const archiveFailed =
      (item: CanopyItem) =>
      (error: unknown): void =>
        failToast("Couldn't archive", error, goTo(item));
    const unarchiveFailed =
      (item: CanopyItem) =>
      (error: unknown): void =>
        failToast("Couldn't move to inbox", error, goTo(item));
    return {
      onOpen: openRun,
      onLeavePane: leavePane,
      onSent: (item, moveOnTo) => {
        readNow(item);
        // A reply stays on the run it answered, from the reply or typed
        // straight into the terminal, so the user can watch it picked up, as
        // Send stays on the thread in mail. The answered one reads as replied
        // where it is, and leaves the band at a later re-rank.
        if (moveOnTo === undefined) return;
        // The user moved to another run while the reply was on its way, or
        // closed the panel: their choice stands.
        if (!showsHost(hostId) || !isSelected(item.runId)) return;
        // ⌘↩: on to the run the reply named as it was pressed, into its reply.
        const next = moveOnTarget(moveOnTo);
        if (!next || next.runId === item.runId) return;
        if (searchRef.current !== null && document.activeElement === searchRef.current) {
          selectNow(next.runId);
        } else {
          openPaneNow(next.runId, "composer");
        }
      },
      onArchive: (item) => {
        if (itemArchived(item)) {
          const turn = item.readMark?.turn ?? 0;
          const undo = reserveUndo();
          safeFireAndForget(
            unarchive(item).then(
              () =>
                undo.land(
                  () =>
                    // Main archives it again only while it has done nothing since
                    // it came back: otherwise that would hide what it did.
                    safeFireAndForget(archive(item, turn).catch(archiveFailed(item))),
                  { line: `Moved '${itemSubject(item)}' to inbox` }
                ),
              (error: unknown) => {
                undo.forget();
                unarchiveFailed(item)(error);
              }
            )
          );
          return;
        }
        // The cursor moves on before the run leaves, as archiving does in mail —
        // only off the run it is on: a row archived from its hover button
        // leaves the user where they were. A run Decisions holds something for
        // stays listed, so the cursor stays with it.
        if (isSelected(item.runId) && !decisionsAttentionHolds(item)) {
          const next = nextAfter(item.runId);
          if (next) focusCardNow(next.runId);
        }
        const before = item.readMark;
        // No toast: the user watched it leave. The panel's undo line and Z take it back.
        const undo = reserveUndo();
        safeFireAndForget(
          archive(item).then(
            (after) => {
              // Refused — the run left, or was respawned: nothing to undo.
              if (after === null) return undo.forget();
              undo.land(
                () => {
                  safeFireAndForget(unarchive(item).catch(unarchiveFailed(item)));
                  // Archiving read it; taking it back puts back what was unread.
                  if (before) undoReads([before], [after]);
                },
                { line: `Archived '${itemSubject(item)}'` }
              );
            },
            (error: unknown) => {
              undo.forget();
              archiveFailed(item)(error);
            }
          )
        );
      },
      onSendFailed: (item, error) => failToast("Couldn't send to agent", error, goTo(item)),
      onAnswer: function answer(item, label) {
        readNow(item);
        // The answer stays on the run it answered, as a reply does.
        safeFireAndForget(
          terminalApi.answer(item.runId, target(item), label).then(
            () => {
              if (!showsHost(hostId) || !isSelected(item.runId)) return;
              // A choice in the pane goes away with the screen it answered, and
              // the keyboard with it, to the page: it goes to the run's row
              // instead, where the next answer is one key away. Anywhere else,
              // Reply and Go to terminal beside the choices included, it stays.
              const active = document.activeElement;
              const lost =
                active === null ||
                active === document.body ||
                active.closest("[data-canopy-detail] [data-canopy-choice]") !== null;
              if (!lost) return;
              if (document.getElementById(canopyCardDomId(item.runId))) {
                focusCardNow(item.runId);
              } else {
                // Its row folded away: the pane keeps the keyboard.
                detailRef.current?.focusComposer();
              }
            },
            (error: unknown) => failToast("Couldn't answer", error, goTo(item))
          )
        );
      },
      // No toast on success: the user watched the name change. A refusal says
      // so and keeps the name it had.
      onRename: (item, title) => {
        const rename = (): Promise<void> =>
          api.rename(item.runId, target(item), title).catch((error: unknown) => {
            failToast("Couldn't rename terminal", error, {
              label: "Retry",
              onClick: () => safeFireAndForget(rename()),
            });
            throw error;
          });
        return rename();
      },
      onTrash: (item) => {
        // No toast: the run leaves for the panel's own Trash, and the undo
        // line and Z take it back. The receipt means something only to the
        // host that trashed it, so Undo goes back there whichever host the
        // panel shows by then.
        const trashedOn = api;
        const undo = reserveUndo();
        safeFireAndForget(
          trashedOn.trash(item.runId, target(item)).then(
            (receipt) => {
              if (receipt === null) return undo.forget();
              undo.land(
                () =>
                  safeFireAndForget(
                    trashedOn.untrash(receipt).catch((error: unknown) =>
                      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
                      notify({
                        type: "error",
                        title: "Couldn't restore terminal",
                        message: formatErrorMessage(error, "It has left the trash."),
                        context: { eventKind: "agent" },
                        duration: 6000,
                      })
                    )
                  ),
                { line: `Trashed '${itemSubject(item)}'` }
              );
            },
            (error: unknown) => {
              undo.forget();
              failToast("Couldn't trash terminal", error, goTo(item));
            }
          )
        );
      },
    };
  }, [
    frame,
    readNow,
    focusCardNow,
    selectNow,
    openPaneNow,
    nextAfter,
    moveOnTarget,
    leavePane,
    showsHost,
    isSelected,
    searchRef,
    detailRef,
    reserveUndo,
    undoReads,
    api,
    terminalApi,
    hostId,
    ownHostId,
  ]);

  /** U: read or unread, by hand. Z takes it back. */
  const toggleRead = useCallback(
    (item: CanopyItem) => {
      if (itemArchived(item)) return;
      const read = item.unread;
      const send = () =>
        api.setRead(item.runId, { spawnedAt: item.row.run.spawnedAt }, read, item.readMark?.turn);
      const undo = reserveUndo();
      safeFireAndForget(
        send().then(
          (after) => {
            if (!after) return undo.forget();
            // A run Canopy had no mark for had nothing unread.
            const before = item.readMark ?? {
              ...after,
              readTurn: after.turn,
              markedUnreadAt: null,
            };
            undo.land(() => undoReads([before], [after]), {
              line: `Marked '${itemSubject(item)}' as ${read ? "read" : "unread"}`,
            });
          },
          (error: unknown) => {
            undo.forget();
            failToast(read ? "Couldn't mark as read" : "Couldn't mark as unread", error, {
              label: "Retry",
              onClick: () => safeFireAndForget(send()),
            });
          }
        )
      );
    },
    [reserveUndo, undoReads, api]
  );

  /**
   * Every unread run in the inbox as listed, read through the turn the list
   * showed: anything that lands after the press stays unread. Undo puts back
   * what each was, unless it has done something since.
   */
  const markAllRead = () => {
    const unread = listed.filter((item) => item.unread);
    if (unread.length === 0) return;
    const before = unread.flatMap((item) => (item.readMark ? [item.readMark] : []));
    const undo = reserveUndo();
    const targets = unread.map((item) => ({
      runId: item.runId,
      spawnedAt: item.row.run.spawnedAt,
      turn: item.readMark?.turn ?? 0,
    }));
    safeFireAndForget(
      (markAllReadReport
        ? markAllReadReport(targets)
        : api.markAllRead(targets).then((marks) => ({ marks, refused: [] as string[] }))
      ).then(
        ({ marks: after, refused }) => {
          // Only the runs a host marked count and can be undone.
          const left = refused.length > 0 ? hostNamesOf(unread, refused) : null;
          if (left === null) {
            undo.land(() => undoReads(before, after), {
              title: "Marked as read",
              message: pluralize(after.length, "agent"),
            });
            return;
          }
          const notDone = `Couldn't confirm it on ${left}. Its agents may still be unread.`;
          if (after.length === 0) {
            undo.forget();
            notify({
              type: "error",
              title: "Couldn't mark as read",
              message: notDone,
              context: { eventKind: "agent" },
              duration: 6000,
              actions: [{ label: "Retry", onClick: markAllRead }],
            });
            return;
          }
          undo.land(() => undoReads(before, after), {
            title: "Marked as read",
            message: `${pluralize(after.length, "agent")} of ${unread.length}. ${notDone}`,
            partial: true,
          });
        },
        (error: unknown) => {
          undo.forget();
          failToast("Couldn't mark as read", error, { label: "Retry", onClick: markAllRead });
        }
      )
    );
  };

  /**
   * Trash the runs a bulk trash confirmed, one call per host, and answer what
   * became of each. One Undo, Z or the line, takes back every run it trashed,
   * on the host that trashed it, whichever host the panel shows by then.
   */
  const trashMany = (
    items: readonly CanopyItem[],
    unchanged?: ReadonlyMap<string, CanopyInputMark>
  ): Promise<CanopyTrashOutcome[]> => {
    const trashedOn = api;
    const targets = items.map((item): CanopyRunTarget => {
      const mark = unchanged?.get(item.runId);
      return { ...bulkTrashTarget(item), ...(mark !== undefined ? { unchanged: mark } : {}) };
    });
    const undo = reserveUndo();
    return trashedOn
      .trashBatch(targets)
      .catch((error: unknown) => refusedOutcomes(targets, error))
      .then((outcomes) => {
        const receipts = outcomes.flatMap((outcome) =>
          "receipt" in outcome ? [outcome.receipt] : []
        );
        if (receipts.length === 0) {
          undo.forget();
          return outcomes;
        }
        undo.land(
          () =>
            safeFireAndForget(
              trashedOn
                .untrashBatch(receipts)
                .then((restored) => restored.filter((outcome) => outcome.error !== undefined))
                .catch((error: unknown) => {
                  const reason = hostRefusal(error);
                  return receipts.map((receipt) => ({ receipt, error: reason }));
                })
                .then((failed) => {
                  if (failed.length === 0) return;
                  // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
                  notify({
                    type: "error",
                    title: "Couldn't restore terminals",
                    message:
                      failed.length === 1
                        ? failed[0]!.error!
                        : `${pluralize(failed.length, "terminal")} weren't restored. ${failed[0]!.error!}`,
                    context: { eventKind: "agent" },
                    duration: 6000,
                  });
                })
            ),
          { line: `Trashed ${pluralize(receipts.length, "agent")}` }
        );
        return outcomes;
      });
  };

  // Trash from a row's menu arms it as its first press does; the pane's
  // button or ⌘⌫ confirms. Bumped per request, for the run it names.
  const [trashArm, setTrashArm] = useState<{ runId: string; request: number } | null>(null);
  // A request is for the run it named while it stays open: coming back to it
  // later must not find Trash armed.
  const openRunId = focusedItem?.runId ?? null;
  useEffect(() => {
    if (trashArm !== null && openRunId !== trashArm.runId) setTrashArm(null);
  }, [trashArm, openRunId]);
  // Rename from a row — its menu, or F2 — opens the run and starts the rename
  // in its title bar, where a grid pane's is.
  const [renameAsk, setRenameAsk] = useState<{ runId: string; request: number } | null>(null);
  useEffect(() => {
    if (renameAsk !== null && openRunId !== renameAsk.runId) setRenameAsk(null);
  }, [renameAsk, openRunId]);
  // Requests are for a run on the host they were made on.
  useEffect(() => {
    setTrashArm(null);
    setRenameAsk(null);
  }, [hostId]);
  const askRename = (item: CanopyItem) => {
    focusCardNow(item.runId);
    setRenameAsk((ask) => ({ runId: item.runId, request: (ask?.request ?? 0) + 1 }));
  };

  // Park and snooze reach this window's fleet service, so only a run on the
  // window's own host offers them.
  const canSetAside = useCallback(
    (item: CanopyItem) => placeOf(item, hostId, ownHostId).hostId === null,
    [hostId, ownHostId]
  );
  const [parkRunId, setParkRunId] = useState<string | null>(null);
  useEffect(() => {
    setParkRunId(null);
  }, [hostId]);
  const closePark = useCallback(() => setParkRunId(null), []);
  const asideFailed = (title: string, error: unknown, retry: () => void) =>
    failToast(title, error, { label: "Retry", onClick: retry });
  // Each gives Z up on the host it was done on: a toast's Retry once another
  // host is shown leaves that host's Z alone. Arrow constants rather than named
  // function expressions: React Compiler can't hoist a function expression that
  // names itself, and gives up on the whole hook.
  const unpark = (item: CanopyItem) => {
    const { runId } = placeOf(item, hostId, ownHostId);
    if (showsHost(hostId)) clearUndo();
    safeFireAndForget(
      window.electron.fleet
        .unparkRun(runId)
        .catch((error: unknown) =>
          asideFailed("Couldn't unpark the agent", error, () => unpark(item))
        )
    );
  };
  const snooze = (item: CanopyItem, option: AgentSnoozeDurationOption) => {
    const { runId } = placeOf(item, hostId, ownHostId);
    if (showsHost(hostId)) clearUndo();
    safeFireAndForget(
      window.electron.fleet
        .snoozeRun(runId, option)
        .catch((error: unknown) =>
          asideFailed("Couldn't snooze the agent", error, () => snooze(item, option))
        )
    );
  };
  const wake = (item: CanopyItem) => {
    const { runId } = placeOf(item, hostId, ownHostId);
    if (showsHost(hostId)) clearUndo();
    safeFireAndForget(
      window.electron.fleet
        .unsnoozeRun(runId)
        .catch((error: unknown) => asideFailed("Couldn't wake the agent", error, () => wake(item)))
    );
  };
  const setAside = {
    canSetAside,
    // Opened once the menu has closed: by then the panel may show another host.
    onPark: (item: CanopyItem) => {
      if (canSetAside(item) && showsHost(hostId)) {
        setParkRunId(placeOf(item, hostId, ownHostId).runId);
      }
    },
    onUnpark: unpark,
    onSnooze: snooze,
    onWake: wake,
  };

  // Decisions' list holds this computer's answers: a run on another host
  // keeps its own there, which this window can't read or act on.
  const canReviewAnswers = (item: CanopyItem) =>
    itemAnswerAttention(item) > 0 && placeOf(item, hostId, ownHostId).hostId === null;
  const answers: CanopyAnswerActions = {
    canReviewAnswers,
    // In the inbox at the run's first stopped delivery (#18048), or the attention
    // list for one the inbox can't list; once the run's last answer has gone, and
    // the control that opened it with it, the close returns to the run's row.
    onReviewAnswers: (item) => {
      if (!canReviewAnswers(item)) return;
      const { runId, workspaceId } = placeOf(item, hostId, ownHostId);
      void openStoppedAnswers(
        { terminalId: runId, projectId: workspaceId },
        {
          returnFocusTo: canopyCardDomId(item.runId),
          // Shown another host by the time the reads land, the list behind it isn't this one.
          stillWanted: () => showsHost(hostId),
        }
      );
    },
  };

  const rowMenu: CanopyRowMenuActions = {
    ...setAside,
    ...answers,
    onOpen: handlers.onOpen,
    // The run already open keeps its pane mounted, so the composer is focused
    // directly; another run's pane takes the keyboard there as it opens.
    onReply: (item) => {
      if (focusedItem?.runId === item.runId && detailRef.current?.focusComposer()) return;
      openPaneNow(item.runId, "composer");
    },
    onToggleRead: toggleRead,
    onReread: function reread(item) {
      safeFireAndForget(
        api
          .reread(item.runId, { spawnedAt: item.row.run.spawnedAt })
          .catch((error: unknown) =>
            failToast(
              "Couldn't read the screen again",
              error,
              frame.goToRun
                ? { label: "Go to terminal", onClick: () => handlers.onOpen(item) }
                : undefined
            )
          )
      );
    },
    onArchive: handlers.onArchive,
    onRename: askRename,
    // Armed once the menu has closed, so only on the host it was asked of.
    onTrash: (item) => {
      if (!showsHost(hostId)) return;
      focusCardNow(item.runId);
      setTrashArm((arm) => ({ runId: item.runId, request: (arm?.request ?? 0) + 1 }));
    },
    onOpenChange: menuOpenChanged,
  };

  // A press spins the button until the refresh it asked for is done, cards
  // included. The background polls never do: they are not news.
  const [refreshes, setRefreshes] = useState(0);
  const refresh = () => {
    setRefreshes((n) => n + 1);
    safeFireAndForget(
      api
        .refresh()
        .catch((error: unknown) =>
          failToast("Couldn't refresh Canopy", error, { label: "Retry", onClick: refresh })
        )
        .finally(() => {
          setRefreshes((n) => n - 1);
          // What the user asked to see, in order now.
          requestRank();
        })
    );
  };

  return {
    readNow,
    handlers,
    toggleRead,
    markAllRead,
    trashMany,
    askRename,
    rowMenu,
    setAside,
    answers,
    parkRunId,
    closePark,
    trashArm,
    renameAsk,
    refreshes,
    refresh,
  };
}
