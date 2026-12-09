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

/** Identity and state, so a process that stops running and starts exiting reads as a change. */
function stateKey(process: ProcessInventoryClosedProcess): string {
  return `${closedProcessKey(process)}:${process.exiting === true ? "exiting" : "running"}`;
}

/**
 * The processes the notice speaks for: everything still running, and the ones
 * stuck exiting while they hold enough memory to matter. A process counts as
 * stuck only once it has been listed exiting for a full poll interval, so one
 * caught for an instant on its way out never raises a notice.
 */
function noticeable(
  processes: readonly ProcessInventoryClosedProcess[],
  isStuck: (process: ProcessInventoryClosedProcess) => boolean
): {
  running: ProcessInventoryClosedProcess[];
  exiting: ProcessInventoryClosedProcess[];
  keys: string[];
} {
  const running = processes.filter((process) => process.exiting !== true);
  const stuck = processes.filter((process) => process.exiting === true && isStuck(process));
  const exiting = (sumMemory(stuck) ?? 0) >= STUCK_EXITING_NOTICE_KB ? stuck : [];
  return { running, exiting, keys: [...running, ...exiting].map(stateKey) };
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
      message: `Started in terminals that have since closed, and stopped, but not yet released. ${released} See them in Running processes.`,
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
export function useClosedTerminalProcessNotice(onView: () => boolean): void {
  const onViewRef = useRef(onView);
  useEffect(() => {
    onViewRef.current = onView;
  }, [onView]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    // Whether a complete reading has set the baseline yet.
    let baselined = false;
    // When this view first saw each listed process exiting. The view's own
    // clock: the inventory's census time is the oldest across hosts, which
    // says nothing about when any one process was read.
    let exitingSince = new Map<string, number>();
    // What the notice already spoke for (or what the baseline held), so a
    // group that dips under the memory threshold and back isn't news again,
    // and a dismissed notice stays dismissed.
    let noticed = new Set<string>();
    // What the notice standing now speaks for.
    let shown = new Set<string>();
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
              // A view that can't show the processes keeps its way to them.
              if (onViewRef.current()) clearNotice();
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
            const processes = snapshot.closedTerminalProcesses;
            const all = new Set(processes.map(stateKey));
            const now = Date.now();
            const since = new Map<string, number>();
            for (const process of processes) {
              if (process.exiting !== true) continue;
              const key = stateKey(process);
              since.set(key, exitingSince.get(key) ?? now);
            }
            exitingSince = since;
            if (!baselined) {
              baselined = true;
              noticed = all;
              return;
            }
            // A quick re-read (the view coming back into sight) isn't a
            // second observation; a full poll interval later is.
            const { running, exiting, keys } = noticeable(
              processes,
              (process) => now - (since.get(stateKey(process)) ?? now) >= CLOSED_PROCESS_POLL_MS
            );
            // Identities are pid + start time, so one that left never returns,
            // and a process only ever moves from running to exiting: what is
            // listed now bounds what the dedup needs to remember.
            const fresh = keys.some((key) => !noticed.has(key));
            noticed = new Set([...noticed].filter((key) => all.has(key)).concat(keys));
            const current = new Set(keys);
            const changed =
              ([...shown].some((key) => !current.has(key)) ||
                keys.some((key) => !shown.has(key))) &&
              noticeStanding();
            if (keys.length === 0) {
              clearNotice();
              shown = current;
              return;
            }
            if (fresh || changed) {
              announce(running, exiting);
              shown = current;
            }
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
      // Its action belongs to the badge that raised it, which is going away.
      clearNotice();
    };
  }, []);
}
