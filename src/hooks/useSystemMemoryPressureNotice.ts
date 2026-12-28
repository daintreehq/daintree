import { useEffect } from "react";
import type {
  SystemMemoryEpisodeHost,
  SystemMemoryNoticesSilencedPayload,
  SystemMemoryPressureDelivery,
  SystemMemoryPressurePayload,
} from "@shared/types/ipc/system";
import { isWindowAttended, notify } from "@/lib/notify";
import { isMac } from "@/lib/platform";
import { subscribeScreenLock } from "@/lib/powerPolicyState";
import { logError } from "@/utils/logger";
import { isElectronAvailable } from "@/hooks/useElectron";
import { pluralize } from "@/lib/pluralize";
import { actionService } from "@/services/ActionService";
import type { NotificationAction } from "@/store/notificationStore";
import { useNotificationStore } from "@/store/notificationStore";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import {
  flushNotificationHistory,
  useNotificationHistoryStore,
} from "@/store/slices/notificationHistorySlice";
import { useSystemMemoryNoticeStore } from "@/store/systemMemoryNoticeStore";
import {
  claimSystemMemoryNotice,
  releaseSystemMemoryNotice,
  setSystemMemoryEpisode,
  setSystemMemoryLaunchNoticeSilenced,
  systemMemoryLaunchHistoryId,
  systemMemoryLaunchNoticeKey,
} from "@/services/systemMemoryLaunchNotice";

const SUPERSEDE_KEY = "system-memory-pressure";

// One-way latch, as in useDiskSpaceWarnings: an app-lifetime listener with no
// teardown, so a remount can never subscribe twice (#10455).
let ipcListenerAttached = false;
/** The episode this renderer heard, while it is open. */
let heardEpisodeId: string | null = null;
/** The key of the machine that episode is on. */
let heardKey = SUPERSEDE_KEY;
/** The inbox row this renderer filed, so a repeat delivery refreshes it instead. */
let filedHistoryId: string | null = null;
/**
 * A silenced episode's critical delivery that couldn't toast here because
 * nobody was looking, or quiet hours held it. With no inbox row to find later,
 * the toast is tried again on the user's return (#18584).
 */
let owedCriticalToast: SystemMemoryPressureDelivery | null = null;

/**
 * Each machine's notices under keys of their own (#18275): history persists
 * across views and supersedes by key, so one machine's must never retire
 * another's. A host's id, not its name, since two can share a name.
 */
function supersedeKeyFor(host: SystemMemoryEpisodeHost | undefined): string {
  return host ? `${SUPERSEDE_KEY}:${host.id}` : SUPERSEDE_KEY;
}

/** One row per episode and level, shared by every project view's inbox (#18274). */
function inboxHistoryId(supersedeKey: string, episodeId: string, critical: boolean): string {
  return `${supersedeKey}:${episodeId}:${critical ? "critical" : "warning"}`;
}

/**
 * The rows a closing delivery leaves over, still active in the shared inbox:
 * a machine's warnings and the launch bar's copy. Those of the episode it
 * closes, and any filed by the time nothing was open. Never a later episode's,
 * which another view may have filed before this one got to the closing edge.
 */
function endedEpisodeRowIds({
  host,
  episodeId,
  noEpisodeAt,
}: SystemMemoryPressureDelivery): string[] {
  const supersedeKey = supersedeKeyFor(host);
  const launchKey = systemMemoryLaunchNoticeKey(host);
  const closed = new Set(
    episodeId === null
      ? []
      : [
          inboxHistoryId(supersedeKey, episodeId, false),
          inboxHistoryId(supersedeKey, episodeId, true),
          systemMemoryLaunchHistoryId(host, episodeId),
        ]
  );
  return useNotificationHistoryStore
    .getState()
    .entries.filter(
      (e) =>
        !e.archivedAt &&
        (closed.has(e.id) || (noEpisodeAt !== undefined && e.timestamp <= noEpisodeAt)) &&
        ((e.supersedeKey === supersedeKey && e.type === "warning") || e.supersedeKey === launchKey)
    )
    .map((e) => e.id);
}

/**
 * Whether the machine the readings were taken on is a Mac: this one, or a
 * host this Shell has seen report macOS or that sent a reading only macOS has.
 */
function measuredOnMac(payload: SystemMemoryPressurePayload): boolean {
  if (!payload.host) return isMac();
  return (
    payload.host.platform === "darwin" ||
    payload.kernelPressureLevel !== null ||
    payload.fseventsdRssMb !== null
  );
}

function formatGb(mb: number): string {
  const gb = mb / 1024;
  return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

/**
 * States only what was measured over threshold — never a cause (#12462) — and,
 * for a remote host's readings, which host they were taken on (#18275). On
 * macOS swap is published only while it grows (#18273), so it says so rather
 * than presenting the occupancy of a dynamically sized swap as the reading.
 */
export function describeSystemMemoryReadings(
  payload: SystemMemoryPressurePayload,
  mac: boolean = measuredOnMac(payload)
): string | null {
  const observed: string[] = [];
  if (payload.kernelPressureLevel !== null) {
    observed.push(
      `macOS reports memory pressure at its ${
        payload.kernelPressureLevel === "critical" ? "critical" : "warning"
      } level`
    );
  }
  if (payload.swapUsedPercent !== null) {
    observed.push(
      payload.swapKind === "commit"
        ? `committed memory is at ${payload.swapUsedPercent}% of its limit`
        : mac
          ? `swap in use grew to ${payload.swapUsedPercent}% of the swap macOS had allocated`
          : `swap is ${payload.swapUsedPercent}% full`
    );
  }
  if (payload.fseventsdRssMb !== null) {
    observed.push(`the fseventsd process is using ${formatGb(payload.fseventsdRssMb)} of memory`);
  }
  if (observed.length === 0) return null;
  const sentence = observed.join(" and ");
  if (payload.host) return `On ${payload.host.name}, ${sentence}.`;
  // "macOS" keeps its own casing at the start of a sentence.
  return sentence.startsWith("macOS")
    ? `${sentence}.`
    : `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

export function formatSystemMemoryPressureMessage(
  payload: SystemMemoryPressurePayload,
  mac: boolean
): string | null {
  const text = describeSystemMemoryReadings(payload, mac);
  if (text === null) return null;
  // The restart advice covers what a reboot resets — swap in use and a grown
  // fseventsd — not a pressure level, which reflects whatever is running now.
  // Swap on macOS is reported for growing, which a restart does not stop.
  const swapResets = payload.swapUsedPercent !== null && !mac;
  if (!swapResets && payload.fseventsdRssMb === null) return text;
  if (payload.host) return `${text} Restarting ${payload.host.name} clears this.`;
  return `${text} Restarting your ${mac ? "Mac" : "computer"} clears this.`;
}

function formatMemory(mb: number): string {
  return mb >= 1024 ? formatGb(mb) : `${Math.round(mb)} MB`;
}

/**
 * Names what Daintree was hosting when the payload was published (#13529):
 * the heaviest projects' terminal trees, then Daintree's own processes. Figures
 * only — it never says which of them, if any, caused the pressure.
 */
export function describeSystemMemoryWorkloads(
  workloads: SystemMemoryPressurePayload["workloads"],
  host?: SystemMemoryEpisodeHost
): string | null {
  if (!workloads) return null;
  const parts = workloads.projects.map((project) => {
    const owner =
      project.projectId === null
        ? "Terminals outside any project"
        : project.projectName
          ? `${project.projectName}'s terminals`
          : "A project's terminals";
    return `${owner} (${pluralize(project.terminalCount, "terminal")}) use ${formatMemory(project.memoryMb)}`;
  });
  if (workloads.appMemoryMb !== null) {
    const app = host ? `Daintree on ${host.name}` : "Daintree itself";
    parts.push(`${app} uses ${formatMemory(workloads.appMemoryMb)}`);
  }
  if (parts.length === 0) return null;
  return `${parts.join(". ")}.`;
}

function buildMemoryUseAction(): NotificationAction {
  return {
    label: "Show memory use",
    actionId: "diagnostics.openWhySlow",
    onClick: async () => {
      await actionService.dispatch("diagnostics.openWhySlow", undefined, { source: "user" });
    },
  };
}

/**
 * Takes down the notice this view raised: its machine recovered or says no
 * episode is open, or this view now shows another machine.
 */
function retireNotice(): void {
  owedCriticalToast = null;
  setSystemMemoryEpisode(null);
  if (heardEpisodeId === null) return;
  heardEpisodeId = null;
  filedHistoryId = null;
  useSystemMemoryNoticeStore.getState().clearNotice();
  const notifications = useNotificationStore.getState();
  for (const notification of notifications.notifications) {
    if (notification.replaceKey === heardKey && !notification.dismissed) {
      notifications.dismissNotification(notification.id);
    }
  }
}

let deliveries: Promise<void> = Promise.resolve();

/**
 * Deliveries are handled one at a time: each may wait on Main to answer a
 * claim, and a later one (a worsening, the recovery) must never land before an
 * earlier one has filed what Main gave it.
 */
export function handleSystemMemoryPressure(payload: SystemMemoryPressureDelivery): Promise<void> {
  deliveries = deliveries
    .then(() => applySystemMemoryPressure(payload))
    .catch((error: unknown) => logError("System memory notice failed", error));
  return deliveries;
}

async function applySystemMemoryPressure(payload: SystemMemoryPressureDelivery): Promise<void> {
  const host = payload.host;
  const supersedeKey = supersedeKeyFor(host);
  // Another machine, or a new episode on this one that a dropped link hid the
  // recovery between: neither inherits the notice, its toast or its launch warning.
  const newEpisode = payload.status !== "normal" && payload.episodeId !== heardEpisodeId;
  if (heardEpisodeId !== null && (heardKey !== supersedeKey || newEpisode)) retireNotice();

  if (payload.status === "normal") {
    retireNotice();
    // Recovery says nothing of its own: there is nothing to do about it, and
    // every project would announce it (#18584). It reaches every view, and one
    // that never heard the episode still retires its rows: the view that filed
    // them may have reloaded since, and nothing else would.
    const held = endedEpisodeRowIds(payload);
    if (held.length === 0) return;
    const history = useNotificationHistoryStore.getState();
    for (const id of held) history.archiveEntry(id);
    // Now, not after the debounce: a cached view's timers may be frozen.
    flushNotificationHistory();
    return;
  }

  const mac = measuredOnMac(payload);
  const reading = describeSystemMemoryReadings(payload, mac);
  const readingMessage = formatSystemMemoryPressureMessage(payload, mac);
  if (!reading || !readingMessage || !payload.episodeId) return;
  const episodeId = payload.episodeId;
  setSystemMemoryEpisode({
    episodeId,
    reading,
    workloads: payload.workloads,
    ...(host && { host }),
  });
  heardEpisodeId = episodeId;
  heardKey = supersedeKey;
  const workloads = describeSystemMemoryWorkloads(payload.workloads, host);
  const message = workloads ? `${readingMessage} ${workloads}` : readingMessage;
  const critical = payload.kernelPressureLevel === "critical";
  // The breakdown reads this machine's processes, so a host's notice has none.
  const action = host ? null : buildMemoryUseAction();
  // An ambient sidebar footer row (#13101), live in every view, and a quiet
  // inbox record, which a later level supersedes and recovery archives.
  useSystemMemoryNoticeStore.getState().setNotice({
    reading,
    detail: message,
    action,
    critical,
    ...(host && { hostName: host.name }),
  });
  const historyId = inboxHistoryId(supersedeKey, episodeId, critical);
  // A move to the kernel's critical level also toasts once, in whichever view
  // the user is looking at: it is the last warning before macOS starts killing
  // processes, Daintree's terminals among them. That needn't be the view that
  // files the row, which may be in a window behind.
  const attended = isWindowAttended();
  owedCriticalToast = critical && !attended && noticesSilenced() ? payload : null;
  const [file, toast] = await Promise.all([
    payload.fileInbox && filedHistoryId !== historyId
      ? claimSystemMemoryNotice(episodeId, critical ? "inbox-critical" : "inbox-warning")
      : false,
    critical && attended ? claimSystemMemoryNotice(episodeId, "critical-toast") : false,
  ]);
  if (!file) {
    // Another view filed this level's row: refresh its figures in place. A row
    // the user dismissed or archived is left gone, here and in every other
    // project, until the episode reaches a new level or a new one opens.
    useNotificationHistoryStore.getState().updateEntryMessage(historyId, message);
  } else {
    filedHistoryId = historyId;
  }
  if (!file && !toast) return;
  const title = critical
    ? host
      ? `Critical memory pressure on ${host.name}`
      : "Critical system memory pressure"
    : host
      ? `High memory use on ${host.name}`
      : "High system memory use";
  // Later publishes at this level only refresh the row, so the toast stays up
  // until recovery takes it down (#13639).
  const id = notify({
    type: "warning",
    priority: toast ? "high" : "low",
    urgent: false,
    countable: false,
    title,
    message,
    replaceKey: supersedeKey,
    supersedeKey,
    // A toast for a row another view filed stays out of the inbox, where the
    // row is, or was until the user dismissed it. So does the one toast a
    // silenced episode still gets, whose row Main refused (#18584).
    ...(file ? { historyId } : { transient: true }),
    context: { eventKind: "systemMemory" },
    ...(action ? { actions: [action] } : {}),
  });
  // Quiet hours or a mute held it back, so a later delivery may try again.
  if (toast && !id) {
    releaseSystemMemoryNotice(episodeId, "critical-toast");
    if (noticesSilenced()) owedCriticalToast = payload;
  }
}

function noticesSilenced(): boolean {
  return !useNotificationSettingsStore.getState().systemMemoryEnabled;
}

/** The user is back at this view: show the critical toast it still owes, unless another showed it. */
export function retryOwedCriticalToast(): Promise<void> {
  deliveries = deliveries
    .then(() => (owedCriticalToast ? applySystemMemoryPressure(owedCriticalToast) : undefined))
    .catch((error: unknown) => logError("System memory notice failed", error));
  return deliveries;
}

/** Focus read inside a focus handler is stale (#10230), so the check runs a frame later. */
function onReturn(): void {
  if (owedCriticalToast === null) return;
  requestAnimationFrame(() => void retryOwedCriticalToast());
}

/** Main's word that memory notices were silenced or turned back on, in whichever view that was done. */
export function handleSystemMemoryNoticesSilenced({
  silenced,
}: SystemMemoryNoticesSilencedPayload): void {
  useNotificationSettingsStore.setState({ systemMemoryEnabled: !silenced });
  setSystemMemoryLaunchNoticeSilenced(silenced);
  if (!silenced) return;
  // Rows already filed stay until recovery, as when any kind is silenced, but
  // a return to this view no longer reports them as news.
  const history = useNotificationHistoryStore.getState();
  const reported = history.entries.filter(
    (e) => e.context?.eventKind === "systemMemory" && !e.archivedAt && !e.summarized
  );
  if (reported.length > 0) history.markSummarized(reported.map((e) => e.id));
}

export function useSystemMemoryPressureNotice(): void {
  useEffect(() => {
    if (!isElectronAvailable() || ipcListenerAttached) return;
    window.electron.events.on("system:memory-notices-silenced", handleSystemMemoryNoticesSilenced);
    window.electron.events.on("system:memory-pressure", handleSystemMemoryPressure);
    window.addEventListener("focus", onReturn);
    subscribeScreenLock((locked) => {
      if (!locked) onReturn();
    });
    ipcListenerAttached = true;
  }, []);
}
