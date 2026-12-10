import type { ActionDanger, ActionSource } from "../actions.js";

export type ActionBreadcrumbSource = ActionSource;

export interface ActionBreadcrumb {
  id: string;
  actionId: string;
  category: string;
  source: ActionBreadcrumbSource;
  danger: ActionDanger;
  durationMs: number;
  timestamp: number;
  args?: Record<string, unknown>;
  count: number;
  /** True when an agent explicitly confirmed a danger:"confirm" action. Absent for user-source and safe actions. */
  confirmed?: boolean;
}

/**
 * Best-effort attribution of why the previous session ended.
 *
 * - "uncaught-exception": JS uncaughtException fired and recordCrash wrote a crash log.
 *   A crash log carries its cause explicitly; this is inferred from the log's
 *   presence only for logs written before the cause was stored.
 * - "native-crash": Crashpad minidump newer than sessionStartMs was found in the dumps dir.
 * - "suspended-then-lost": Marker showed an in-flight suspend stamp at next launch.
 * - "power-loss": os.uptime() at next launch is shorter than wall-clock time since
 *   sessionStartMs, meaning the system rebooted. Reliable in the positive direction
 *   only — sleep pauses uptime, so the absence of this signal does not prove a reboot
 *   did not happen.
 * - "external-kill": Marker heartbeat is older than the staleness threshold while
 *   os.uptime() shows no reboot, indicating the process was killed without a chance
 *   to clean up (SIGKILL, OOM killer, force-quit).
 * - "unknown": None of the signals above fired.
 */
export type CrashCause =
  | "uncaught-exception"
  | "native-crash"
  | "suspended-then-lost"
  | "power-loss"
  | "external-kill"
  | "unknown";

/**
 * Which evidence a crash entry's `timestamp` came from. Only "recorded" and
 * "watchdog" are the moment of death; the rest are the last sign of life
 * written before it ("suspend" the sleep it never woke from, "backup" and
 * "heartbeat" the last periodic write), and "relaunch" means nothing earlier
 * survived, so the time is when the next launch found the marker.
 */
export type CrashTimestampSource =
  | "recorded"
  | "watchdog"
  | "suspend"
  | "backup"
  | "heartbeat"
  | "relaunch";

export interface CrashLogEntry {
  id: string;
  timestamp: number;
  /** Absent on entries written before the source was stored. */
  timestampSource?: CrashTimestampSource;
  /** The dead session's last marker heartbeat, for entries rebuilt from the marker. */
  lastHeartbeatMs?: number;
  appVersion: string;
  platform: string;
  osVersion: string;
  arch: string;
  errorMessage?: string;
  errorStack?: string;
  sessionDurationMs?: number;
  electronVersion?: string;
  nodeVersion?: string;
  chromeVersion?: string;
  v8Version?: string;
  isPackaged?: boolean;
  totalMemory?: number;
  freeMemory?: number;
  heapUsed?: number;
  heapTotal?: number;
  rss?: number;
  panelCount?: number;
  panelKinds?: Record<string, number>;
  windowCount?: number;
  cpuCount?: number;
  gpuAccelerationDisabled?: boolean;
  processUptime?: number;
  recentActions?: ActionBreadcrumb[];
  crashCause?: CrashCause;
  /**
   * Precise sub-classification for watchdog-driven kills. Complements
   * crashCause (which is heuristic-only): when the external watchdog
   * SIGKILLs main after missed heartbeats, it writes a sidecar flag and
   * this field is set on the entry. Absent = no watchdog signal.
   */
  cause?: "watchdog-deadlock";
  watchdogKilledAt?: number;
  watchdogMissedBeats?: number;
  watchdogMainPid?: number;
  /** Which watchdog deadline ran out. Absent on kills recorded before #14367. */
  watchdogKillReason?: WatchdogKillReason;
  /** Beats with no ping and no write to a file only main writes. */
  watchdogBeatsSinceProgress?: number;
  /** What earned the kill a longer deadline, when something did. */
  watchdogPressureEvidence?: string;
}

/**
 * - `unresponsive`: main went silent with no sign of memory pressure.
 * - `unresponsive-under-pressure`: main went silent under pressure evidence and
 *   stayed silent past the longer deadline.
 * - `no-progress-under-external-pressure`: main went silent while the machine
 *   was under confirmed pressure that Daintree's own processes didn't account
 *   for, and showed no sign of progress for the longest deadline.
 */
export type WatchdogKillReason =
  | "unresponsive"
  | "unresponsive-under-pressure"
  | "no-progress-under-external-pressure";

/**
 * Why a panel was flagged `isSuspect`. `crash-window` = created within
 * `SUSPECT_WINDOW_MS` of the crash. `repeated-suspect` is reserved for a
 * future flow that propagates the quarantine ledger's consecutive-suspect
 * count into the crash dialog; it is not produced yet.
 */
export type PanelSuspectReason = "crash-window" | "repeated-suspect";

export interface PanelSummary {
  id: string;
  /** Workspace whose persisted layout held the panel; absent for the legacy global list. */
  projectId?: string;
  kind: string;
  title: string;
  cwd?: string;
  worktreeId?: string;
  location: "grid" | "dock";
  isSuspect: boolean;
  /** Present only when `isSuspect` is true; drives per-panel reason copy. */
  suspectReason?: PanelSuspectReason;
  /**
   * The agent restore relaunches this panel under, resolved from the snapshot
   * by the rule respawn uses, so the dialog can draw that agent's mark. Absent
   * for plain terminals and non-PTY panels.
   */
  launchAgentId?: string;
  /** Hex preset colour the panel's agent was launched with, for its mark. */
  agentPresetColor?: string;
  agentState?: string;
  lastStateChange?: number;
}

/**
 * Renderer-facing summary of a panel that the suspect ledger is currently
 * quarantining — i.e., the panel was flagged `isSuspect` on enough consecutive
 * crashed boots to cross the quarantine threshold. Skipped from restore in
 * safe mode and surfaced in `SafeModeBanner` with a "Restore panel" affordance.
 */
export interface QuarantinedPanelSummary {
  id: string;
  kind: string;
  title: string;
  cwd?: string;
  worktreeId?: string;
}

export interface PendingCrash {
  logPath: string;
  entry: CrashLogEntry;
  hasBackup: boolean;
  backupTimestamp?: number;
  panels?: PanelSummary[];
  crashCount?: number;
}

export interface CrashRecoveryConfig {
  autoRestoreOnCrash: boolean;
}

export type CrashRecoveryAction = { kind: "restore"; panelIds: string[] } | { kind: "fresh" };
