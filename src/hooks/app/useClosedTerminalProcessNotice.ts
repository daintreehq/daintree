import { useEffect, useRef } from "react";
import type { ProcessInventoryClosedProcess } from "@shared/types/processes";
import { processesClient } from "@/clients/processesClient";
import { notify } from "@/lib/notify";
import { isProjectViewObservable, subscribeProjectViewObservability } from "@/lib/viewCacheState";
import { useNotificationStore } from "@/store/notificationStore";
import {
  closedProcessKey,
  describeClosedSummary,
  describeExitingSummary,
  sumMemory,
} from "@/components/Project/processesView";

export const CLOSED_PROCESS_POLL_MS = 15_000;
/**
 * Processes stuck exiting are announced only once they hold this much between
 * them (1 GiB): they're past any signal, so the notice is about memory, not about a close
 * that failed.
 */
export const STUCK_EXITING_NOTICE_KB = 1024 * 1024;
const SUPERSEDE_KEY = "closed-terminal-processes";

/**
 * The processes the notice speaks for: everything still running, and the
 * exiting ones only while they hold enough memory to matter. Keyed by identity
 * and state, so a process that stops running and starts exiting counts as a
 * change.
 */
function noticeable(processes: readonly ProcessInventoryClosedProcess[]): {
  running: ProcessInventoryClosedProcess[];
  exiting: ProcessInventoryClosedProcess[];
  keys: string[];
} {
  const running = processes.filter((process) => process.exiting !== true);
  const allExiting = processes.filter((process) => process.exiting === true);
  const exiting = (sumMemory(allExiting) ?? 0) >= STUCK_EXITING_NOTICE_KB ? allExiting : [];
  const keys = [
    ...running.map((process) => `${closedProcessKey(process)}:running`),
    ...exiting.map((process) => `${closedProcessKey(process)}:exiting`),
  ];
  return { running, exiting, keys };
}

function describeNotice(
  running: readonly ProcessInventoryClosedProcess[],
  exiting: readonly ProcessInventoryClosedProcess[]
): { title: string; message: string } {
  if (exiting.length === 0) {
    return {
      title: describeClosedSummary(running),
      message:
        "Started in terminals that have since closed, and still running. See them in Running processes.",
    };
  }
  const released =
    "The system frees their memory when it finishes the exit, or at the next restart.";
  if (running.length === 0) {
    return {
      title: describeExitingSummary(exiting),
      message: `Stopped when their terminals closed, but not yet released. ${released} See them in Running processes.`,
    };
  }
  return {
    title: `${describeClosedSummary(running)} · ${describeExitingSummary(exiting)}`,
    message: `Some processes from closed terminals are still running; the rest stopped but are stuck exiting. ${released} See them in Running processes.`,
  };
}

/**
 * Raises one grid-bar notice when a process outlives the terminal that started
 * it (#13174), with a way into the processes view to see and kill it. A process
 * that took the kill but is stuck exiting isn't one the close left running: it
 * is announced only while such processes hold a lot of memory, and as stuck
 * exiting (#18383).
 *
 * The first read is a baseline: whatever is already running then was either
 * announced by the view that was visible when it appeared, or is listed in the
 * processes view — announcing it again on every project switch would be noise.
 * After that, only identities this view hasn't seen raise the notice; a
 * notice already up is refreshed when some of its processes end, and leaves
 * once nothing from a closed terminal is running. Each view keeps its own
 * memory, so a survivor announced in one project is announced again by a
 * cached view whose last reading predates it. Reads only while the view is observable.
 */
export function useClosedTerminalProcessNotice(onView: () => void): void {
  const onViewRef = useRef(onView);
  useEffect(() => {
    onViewRef.current = onView;
  }, [onView]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let seen: Set<string> | null = null;
    let noticeId: string | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    // The user can dismiss the notice from the grid bar; a dismissed one is not
    // brought back just because some of its processes ended.
    const noticeStanding = (): boolean => {
      if (noticeId === null) return false;
      const notice = useNotificationStore
        .getState()
        .notifications.find((candidate) => candidate.id === noticeId);
      if (notice && !notice.dismissed) return true;
      noticeId = null;
      return false;
    };

    const clearNotice = () => {
      if (noticeId === null) return;
      useNotificationStore.getState().removeNotification(noticeId);
      noticeId = null;
    };

    const announce = (
      running: ProcessInventoryClosedProcess[],
      exiting: ProcessInventoryClosedProcess[]
    ) => {
      clearNotice();
      const { title, message } = describeNotice(running, exiting);
      // eslint-disable-next-line no-restricted-syntax -- notify-event-kind: ok
      const id = notify({
        type: "info",
        placement: "grid-bar",
        title,
        message,
        inboxMessage: message,
        duration: 0,
        supersedeKey: SUPERSEDE_KEY,
        actions: [
          {
            label: "View processes",
            variant: "primary",
            onClick: () => {
              clearNotice();
              onViewRef.current();
            },
          },
        ],
      });
      noticeId = id || null;
    };

    const read = () => {
      if (inFlight || !isProjectViewObservable()) return;
      inFlight = true;
      // Deferred so a bridge that isn't there rejects instead of throwing here.
      Promise.resolve()
        .then(() => processesClient.getSnapshot())
        .then(
          (snapshot) => {
            if (cancelled) return;
            // A host that didn't answer, or a census that failed, hides
            // processes rather than proving them gone. Only a complete, fresh
            // reading may set the baseline, announce, or withdraw.
            if (!snapshot.complete || !snapshot.samplesAvailable) return;
            const { running, exiting, keys } = noticeable(snapshot.closedTerminalProcesses);
            const previous = seen;
            // Identities are pid + start time, so one that left never returns,
            // and a process only ever moves from running to exiting: the
            // current set is all the memory dedup needs.
            const current = new Set(keys);
            seen = current;
            if (previous === null) return;
            if (keys.length === 0) {
              clearNotice();
              return;
            }
            const fresh = keys.some((key) => !previous.has(key));
            const shrank = [...previous].some((key) => !current.has(key)) && noticeStanding();
            if (fresh || shrank) announce(running, exiting);
          },
          () => {
            // A failed read says nothing about what's running; the processes
            // view owns reporting that the list couldn't be read.
          }
        )
        .finally(() => {
          inFlight = false;
        });
    };

    const start = () => {
      if (timer !== null) return;
      read();
      timer = setInterval(read, CLOSED_PROCESS_POLL_MS);
    };
    const stop = () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };

    if (isProjectViewObservable()) start();
    const offObservability = subscribeProjectViewObservability((observable) => {
      if (observable) start();
      else stop();
    });

    return () => {
      cancelled = true;
      stop();
      offObservability();
      // Its action opens this badge's dialog, which is going away with it.
      clearNotice();
    };
  }, []);
}
