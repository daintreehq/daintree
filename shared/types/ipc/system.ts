import type { AgentId } from "../agent.js";
import type { AgentInstallBlock, AgentInstallOS } from "../../config/agentRegistry.js";

/** Open external URL payload */
export interface SystemOpenExternalPayload {
  url: string;
}

/** Payload for opening a path */
export interface SystemOpenPathPayload {
  path: string;
}

/** Payload for opening a file in the configured external editor */
export interface SystemOpenInEditorPayload {
  path: string;
  line?: number;
  col?: number;
}

/**
 * What an open-in-editor did instead of opening, when it couldn't. Undefined
 * means the editor was asked to open it.
 */
export type SystemOpenInEditorFallback =
  | SystemOpenInEditorCopiedHostPath
  | SystemOpenInEditorNeedsTerminal;

/**
 * A window attached to a remote host: no editor here could open the host's
 * file, so its path went to this machine's clipboard.
 */
export interface SystemOpenInEditorCopiedHostPath {
  outcome: "copied-host-path";
  path: string;
  /** The host's display name, for the notice that says where the path is. */
  hostName: string;
}

/**
 * The chosen editor only runs in a terminal, so nothing was launched: started
 * detached it would be a process nobody can see.
 */
export interface SystemOpenInEditorNeedsTerminal {
  outcome: "needs-terminal";
  /** The chosen editor's display name, for the notice that explains the setup. */
  editorName: string;
  /** The program a terminal app would run for it, for the notice's example. */
  command: string;
}

/** System wake event payload */
export interface SystemWakePayload {
  /** Duration of sleep in milliseconds */
  sleepDuration: number;
  /** Timestamp when the system woke */
  timestamp: number;
}

/** One project's terminals and everything they spawned, as last measured. */
export interface SystemMemoryWorkload {
  /** Null for terminals no project owns. */
  projectId: string | null;
  /** The project's name when main could resolve it. */
  projectName: string | null;
  terminalCount: number;
  memoryMb: number;
}

/** Memory Daintree itself hosts, measured when the payload was published. */
export interface SystemMemoryWorkloads {
  /** Daintree's own Electron processes; null when that sweep failed. */
  appMemoryMb: number | null;
  /** Heaviest first, at most a handful; empty when the terminal sweep failed. */
  projects: SystemMemoryWorkload[];
  /** Live agent terminals across every project on this host; null when not every shard answered. */
  agentsRunning: number | null;
  /** This host's physical memory; null when it couldn't be read. */
  memoryTotalMb: number | null;
}

/**
 * Pushed on the edges of a sustained system-memory episode: `degraded` when it
 * opens and again each time it worsens (#13529), `normal` once when it clears.
 * Observations only — the worst of the episode so far: each figure is non-null
 * once that measurement has been published over its threshold, carrying its
 * latest over-threshold value, and the kernel level is the highest published;
 * all are null on `normal`.
 */
export interface SystemMemoryPressurePayload {
  status: "degraded" | "normal";
  /** Percent of swap in use; on Windows, of the commit limit (see `swapKind`). */
  swapUsedPercent: number | null;
  swapKind: "swap" | "commit";
  /** Resident memory of the macOS `fseventsd` daemon, in MB. Darwin only. */
  fseventsdRssMb: number | null;
  /** The level `kern.memorystatus_vm_pressure_level` reported. Darwin only. */
  kernelPressureLevel: "warn" | "critical" | null;
  /** True on a publish after the first in the episode, each one worse than the last. */
  escalated: boolean;
  /** What Daintree was hosting at the time; null on `normal` or when nothing could be read. */
  workloads: SystemMemoryWorkloads | null;
  /**
   * The remote host the readings were taken on, stamped by the Shell that
   * received them; absent for this machine's own (#18275).
   */
  host?: SystemMemoryEpisodeHost;
  /**
   * The machine's standing state sent to a view that just attached or came
   * back, not an edge it measured: a `normal` one clears a notice silently.
   */
  replay?: true;
  /**
   * Which episode this is on a remote host, as that host sends it: the same
   * through its escalations and replays, a new one after each recovery, so
   * readings that happen to repeat still read as a new episode. Null on
   * standing state with no episode open.
   */
  episodeId?: string | null;
}

export interface SystemMemoryEpisodeHost {
  id: string;
  /** What the user calls the host on this Shell. */
  name: string;
  /**
   * The host's OS when this Shell has seen it, which decides how its swap
   * reading reads (#18273); absent when unknown.
   */
  platform?: "darwin" | "linux";
}

/** A system-memory notice surface shown at most once per episode (#18274). */
export type SystemMemoryNoticeSurface =
  | "inbox-warning"
  | "inbox-critical"
  | "critical-toast"
  | "launch-bar";

/**
 * A system-memory payload as Main hands it to one project view (#18274). Every
 * view hears the episode, but the user is shown each notice once per episode:
 * a view claims a surface from Main before showing it.
 */
export interface SystemMemoryPressureDelivery extends SystemMemoryPressurePayload {
  /** The episode this payload opens, worsens, or (on `normal`) closes; null on a `normal` with none open. */
  episodeId: string | null;
  /** No view had claimed the inbox row for the episode's current level when this was sent. */
  fileInbox: boolean;
  /**
   * On a `normal`: this machine had no episode open at this time (epoch ms), so
   * any row its episodes filed by then is over. A view hears it on load too, as
   * the one that filed a row may have been reloading when its episode closed
   * (#18584). Absent when the payload says nothing of the machine it names.
   */
  noEpisodeAt?: number;
}

/** Memory notices were silenced or turned back on for this app (#18584). */
export interface SystemMemoryNoticesSilencedPayload {
  silenced: boolean;
}

/**
 * Availability for an individual agent CLI.
 *
 * - `missing`: binary not found via any probe (PATH, native installer path, npm global bin).
 * - `installed`: binary found but cannot be launched directly (e.g. WSL-detected on
 *   Windows, where direct spawn isn't wired up yet).
 * - `ready`: binary found, launchable, and credentials confirmed. Auth discovery
 *   succeeded — the agent can start without a login prompt.
 * - `blocked`: binary exists but execution was denied (security software like Santa,
 *   CrowdStrike, SentinelOne, or Windows Defender, or missing execute permission).
 *   Distinct from `missing` because the fix is a permissions/allowlist change, not
 *   a reinstall.
 * - `unauthenticated`: binary found and launchable, but the passive auth probe found
 *   no credentials. The CLI will prompt for login on first launch. Distinct from
 *   `ready` so the UI can show a "Login required" nudge without gating launch.
 */
export type AgentAvailabilityState =
  | "missing"
  | "installed"
  | "ready"
  | "blocked"
  | "unauthenticated";

/** CLI availability status for AI agents */
export type CliAvailability = Record<AgentId, AgentAvailabilityState>;

/**
 * Which probe layer located the CLI binary. Populated alongside
 * {@link AgentCliDetail.resolvedPath} for the Settings diagnostics surface.
 */
export type AgentCliProbeSource = "which" | "native" | "npm-global" | "wsl" | "chosen";

/**
 * Reason a binary exists but cannot be executed. Only set when
 * {@link AgentCliDetail.state} is `"blocked"`.
 */
export type AgentCliBlockReason = "security" | "permissions";

/**
 * Detailed CLI detection info surfaced for diagnostics. Kept as a parallel
 * type so the existing {@link CliAvailability} IPC surface stays unchanged.
 *
 * `resolvedPath` contract:
 * - For `which`/`native`/`npm-global` probes: absolute filesystem path to the binary.
 * - For `wsl`: synthetic `wsl:<distro>` (execution target, not a Windows path).
 * - `null` when the binary was not found or execution was blocked before
 *   a path could be resolved.
 */
export interface AgentCliDetail {
  state: AgentAvailabilityState;
  resolvedPath: string | null;
  via: AgentCliProbeSource | null;
  /** Human-readable diagnostic message for UI (e.g. blocked-by-security reason). */
  message?: string;
  /** Reason when `state === "blocked"`. */
  blockReason?: AgentCliBlockReason;
  /** WSL distribution used when `via === "wsl"`. */
  wslDistro?: string;
  /**
   * The copy the user chose to launch, when they chose one. Launches start this
   * path and nothing else: while it is `missing` or `blocked` they fail rather than
   * start whichever copy PATH reaches first.
   */
  chosenPath?: string;
  /**
   * All distinct paths the PATH probe found (an in-process walk on POSIX, an
   * in-process PATH search on Windows), in PATH order. Populated only when the
   * probe succeeded via the PATH layer (`via: "which"`), so never with a
   * {@link AgentCliDetail.chosenPath}. The first entry equals
   * {@link AgentCliDetail.resolvedPath}; additional entries are the duplicate
   * installs that drove the duplicate-detection notification.
   */
  allResolvedPaths?: string[];
  /**
   * Passive auth discovery result. Populated alongside the binary probe to
   * drive onboarding nudges ("Needs Setup" tray section, Settings auth
   * panel) without gating launch.
   *
   * - `true`: a credential file or env var was detected for this agent.
   * - `false`: the agent declares an `authCheck` in the registry, the check
   *   ran, and nothing was found (or it failed / timed out). Show the nudge.
   * - `undefined`: no `authCheck` is configured, or the agent is in a state
   *   where discovery doesn't apply (WSL-capped, blocked, missing). Do not
   *   show a nudge.
   */
  authConfirmed?: boolean;
  /**
   * The version a found copy reported when its `--version` output named the
   * different program the registry's `version.incompatible` describes. Set only
   * with `state: "installed"`, and with `message` saying what to do instead.
   */
  incompatibleVersion?: string;
  /**
   * The most recent check didn't observe this agent: it ran out of time before
   * the agent answered (`timeout`), or its probe threw (`error`). `state` is
   * then carried over from an earlier check, or `missing` when there was none.
   */
  unconfirmed?: "timeout" | "error";
}

/** Map of agent ID → detailed detection result. */
export type AgentCliDetails = Partial<Record<AgentId, AgentCliDetail>>;

/** A CLI check the machine the agents run on published. */
export interface CliAvailabilitySnapshot {
  availability: CliAvailability;
  details: AgentCliDetails;
  /** When the check published, on that machine's clock (epoch ms). */
  checkedAt: number;
  /**
   * Counts the checks this run of the host has published, so a view keeps the
   * newest whatever order a push and an answer reach it in.
   */
  revision: number;
  /** Names this run of the host; `revision` counts from 1 again in the next. */
  hostRunId: string;
}

/** `refresh` waits for a check that starts after the call; `read` takes the last. */
export type CliAvailabilitySnapshotMode = "read" | "refresh";

/** One copy of an agent's CLI found on the machine the agent runs on. */
export interface AgentCliCopy {
  /** Where the copy was found, as found: a symlink is not followed for display. */
  path: string;
  /**
   * What this copy said when asked for its version: the version number, or the
   * first line it printed when that held none. `null` when it reported nothing.
   */
  version: string | null;
  /** True for the copy agent launches start. */
  launches: boolean;
}

/** Version information for an agent */
export interface AgentVersionInfo {
  /** Agent ID */
  agentId: AgentId;
  /** Current installed version (null if not installed) */
  installedVersion: string | null;
  /** Latest available version (null if unable to check) */
  latestVersion: string | null;
  /** Whether an update is available */
  updateAvailable: boolean;
  /** Last check timestamp */
  lastChecked: number | null;
  /** Error message if version check failed */
  error?: string;
}

/** Agent update settings */
export interface AgentUpdateSettings {
  /** Enable automatic update checks */
  autoCheck: boolean;
  /** Check frequency in hours (default: 24) */
  checkFrequencyHours: number;
  /** Last automatic check timestamp */
  lastAutoCheck: number | null;
}

/** Severity level for a prerequisite check */
export type PrerequisiteSeverity = "fatal" | "warn" | "silent";

/** Declarative specification for a single prerequisite tool */
export interface PrerequisiteSpec {
  /** Binary/tool name used for PATH lookup (e.g. "git", "gh", "claude") */
  tool: string;
  /** Human-readable display name (e.g. "Git", "GitHub CLI") */
  label: string;
  /** Binary to execute for PATH lookup (defaults to tool if omitted) */
  command?: string;
  /** Arguments to retrieve version (e.g. ["--version"]) */
  versionArgs: string[];
  /** How critical this prerequisite is */
  severity: PrerequisiteSeverity;
  /** Minimum semver version required (e.g. "18.0.0") */
  minVersion?: string;
  /** URL for installation instructions */
  installUrl?: string;
  /** OS-specific install instructions shown inline when the tool is missing */
  installBlocks?: Partial<Record<AgentInstallOS, AgentInstallBlock[]>>;
  /**
   * On macOS this tool is supplied by the Xcode Command Line Tools, so
   * `/usr/bin/<tool>` exists as a shim even when the tools are absent.
   * Executing that shim pops the system installer dialog, which is not
   * something a background startup probe may do — the check runs
   * `xcode-select -p` first and skips the exec when it fails. Only consulted
   * when the PATH lookup actually resolved to the shim path.
   */
  macosCommandLineTool?: boolean;
}

/**
 * Why a prerequisite came back unavailable. Lets the UI distinguish "not
 * installed at all" from "the macOS Command Line Tools shim is present but
 * non-functional", which need different recovery flows.
 */
export type PrerequisiteUnavailableReason =
  | "not-found"
  | "version-command-failed"
  | "macos-command-line-tools-missing";

/** Result of checking a single system prerequisite */
export interface PrerequisiteCheckResult {
  /** Tool name (e.g. "git", "node", "npm") */
  tool: string;
  /** Human-readable display name */
  label: string;
  /**
   * Whether the tool was found in PATH *and* its version command exited
   * successfully. A tool whose binary exists but cannot execute (the macOS
   * Command Line Tools shim) is NOT available.
   */
  available: boolean;
  /** Why the tool is unavailable; undefined when `available` is true */
  unavailableReason?: PrerequisiteUnavailableReason;
  /** Detected version string (e.g. "2.43.0"), null if not available */
  version: string | null;
  /** Severity level from the spec */
  severity: PrerequisiteSeverity;
  /** Whether the installed version meets the minimum requirement */
  meetsMinVersion: boolean;
  /** Minimum version required (for UI display), undefined if none */
  minVersion?: string;
  /** Installation URL (for UI display), undefined if none */
  installUrl?: string;
  /** OS-specific install instructions (for UI display), undefined if none */
  installBlocks?: Partial<Record<AgentInstallOS, AgentInstallBlock[]>>;
}

/** Full system health check result */
export interface SystemHealthCheckResult {
  /** Results for each checked prerequisite */
  prerequisites: PrerequisiteCheckResult[];
  /** True when all fatal prerequisites are available and meet minimum version */
  allRequired: boolean;
}

/** Options for a system health check run */
export interface SystemHealthCheckOptions {
  /** Include agent-declared prerequisites on top of the baseline set */
  agentIds?: string[];
  /**
   * Check only `fatal` prerequisites. This is the startup path: it is the
   * only variant that is cached in main, because every project view renders
   * its own AppLayout and would otherwise spawn the probe once per view.
   */
  fatalOnly?: boolean;
  /**
   * Re-probe instead of returning the cached fatal-only result. Concurrent
   * forced runs still share a single probe. Only meaningful with `fatalOnly`;
   * every other variant is always fresh.
   */
  force?: boolean;
}

/** Hardware information for computing panel limit defaults */
export interface HardwareInfo {
  totalMemoryBytes: number;
  logicalCpuCount: number;
}

/** Summary of real app memory metrics from app.getAppMetrics() */
export interface AppMetricsSummary {
  /**
   * Aggregate memory across Daintree's Electron processes, in MB: physical
   * footprint on macOS, working set elsewhere. 0 when unavailable.
   */
  totalMemoryMB: number;
  /**
   * The same aggregate with the GPU process at its resident size, which is what
   * the badge's warning thresholds compare against: its footprint is mostly
   * graphics memory (#13637). When absent, readers fall back to the total.
   */
  pressureMemoryMB?: number;
  /** Set when the metric could not be read; the renderer should suppress the value rather than show 0. */
  unavailable?: true;
}

/** Per-process metrics entry from app.getAppMetrics() */
export interface ProcessMetricEntry {
  pid: number;
  type: string;
  name: string;
  memoryMB: number;
  cpuPercent: number;
  /**
   * Names of the projects whose views run in this renderer, for "Tab" processes
   * only. Absent when no project owns the process (GPU/utility/browser, an
   * unbound welcome view) — an array because project views share one
   * session partition and URL, so Chromium can collapse several into a single
   * renderer process. Sorted, deduped, and never empty when present.
   */
  projectNames?: string[];
}

/** V8 heap statistics from the main process */
export interface HeapStats {
  usedMB: number;
  limitMB: number;
  percent: number;
  externalMB: number;
}

/** Diagnostics info including uptime and event loop lag */
export interface DiagnosticsInfo {
  uptimeSeconds: number;
  eventLoopP99Ms: number;
  /** Total physical RAM (MB) from os.totalmem(); omitted when unreadable. */
  systemTotalMB?: number;
  /** Available physical RAM (MB) — free (+ purgeable and file-backed on macOS) from process.getSystemMemoryInfo(); omitted when unreadable. */
  systemAvailableMB?: number;
}

/** The review dialog's "Logs from" choices. */
export type DiagnosticsTimeWindowId = "5m" | "30m" | "launch" | "update" | "full";

/** A file the bundle saves beside `diagnostics.json`. */
export interface DiagnosticsBundleMember {
  /** Path inside the ZIP. */
  name: string;
  /** Uncompressed UTF-8 size before redaction. */
  bytes: number;
  /**
   * Set on the newest fatal crash record when it predates the window: it ships
   * whatever window is chosen (#13527).
   */
  outsideWindow?: boolean;
}

/** Payload returned by the review collection IPC. */
export interface DiagnosticsReviewPayload {
  /** Raw diagnostic data (keyed by section). */
  payload: Record<string, unknown>;
  /** Ordered section keys for the review dialog. */
  sectionKeys: string[];
  /** Safe-stringified JSON preview (already redacted). */
  previewJson: string;
  /**
   * Approximate epoch (ms) the app process started, captured in the main
   * process. Backs the "Since application launch" time-window option so the
   * renderer can compute an absolute cutoff without a separate IPC round-trip.
   */
  appLaunchTimestamp: number;
  /**
   * When the running version first launched, whatever route installed it.
   * Null until a version change has been observed on this profile. Backs the
   * "Since updating to …" time-window option.
   */
  versionFirstRun: VersionFirstRunBoundary | null;
  /**
   * Epoch (ms) of the first line in the oldest retained log file, or null when
   * unknown. Lets the renderer tell when rotation has already dropped logs
   * from after the version boundary.
   */
  oldestRetainedLogMs: number | null;
  /**
   * Epoch (ms) the review was collected. Relative windows resolve against it,
   * and the saved log files stop at it, so lines written while the dialog is
   * open are left out.
   */
  collectedAtMs: number;
  /**
   * The log files the bundle saves for each offered window, when the Logs
   * section is included. Windows not offered are absent.
   */
  logMembers: Partial<Record<DiagnosticsTimeWindowId, DiagnosticsBundleMember[]>>;
}

export interface VersionFirstRunBoundary {
  version: string;
  firstRunAtMs: number;
}

/** User selections sent to the save-bundle IPC. */
export interface DiagnosticsBundleSavePayload {
  /** The reviewed and filtered payload (what the user saw in preview). */
  payload: Record<string, unknown>;
  /** Sections the user chose to include. */
  enabledSections: Record<string, boolean>;
  /** Find-and-replace redaction rules. */
  replacements: Array<{ kind?: "literal" | "regex"; find: string; replace: string }>;
  /**
   * Absolute epoch (ms) cutoff for log inclusion. Entries and rotated log
   * files older than this are excluded from the bundle. `null`/omitted means
   * full history (no time bound).
   */
  timeWindowStartMs?: number | null;
  /**
   * `collectedAtMs` of the review being saved. Log lines and crash records
   * dated after it are left out. Omitted means no upper bound.
   */
  collectedAtMs?: number | null;
}

/**
 * Result of starting a renderer CPU profile recording. `expiresAt` is the
 * epoch (ms) when the main-side auto-stop fires; the renderer derives its
 * countdown from it rather than running an independent timer.
 */
export type RendererCpuProfileStartResult =
  | { status: "started"; expiresAt: number }
  | {
      status: "failed";
      reason: "already-recording" | "webcontents-destroyed" | "cdp-error";
      message?: string;
    };

/**
 * Result of collecting a renderer CPU profile. `canceled` means the user
 * dismissed the save dialog (silent, not an error). `devtools-detached`
 * means something (typically DevTools) stole the CDP session mid-recording
 * and the profile data is unrecoverable. `capture-failed` is any other
 * `Profiler.stop` failure, with the debugger still attached.
 */
export type RendererCpuProfileStopResult =
  | { status: "saved" }
  | { status: "canceled" }
  | {
      status: "failed";
      reason:
        | "not-recording"
        | "already-stopping"
        | "devtools-detached"
        | "capture-failed"
        | "save-failed";
      message?: string;
    };

/**
 * What a project view's DOM showed about whether clicks could land, read by
 * the preload each time the view answers a LoAF sample. Elements are named by
 * tag and role only; nothing reads text, values or classes.
 */
export interface RendererInputBlockingSnapshot {
  /**
   * Computed `pointer-events` of `<body>` — "auto", "none" (a modal Radix
   * layer sets it), "other", or "" when there was no body.
   */
  bodyPointerEvents: string;
  /** `inert` on `<html>` or `<body>`. */
  rootInert: boolean;
  inertCount: number;
  /** `body[data-scroll-locked]`, set by react-remove-scroll under a modal layer. */
  scrollLocked: boolean;
  /** `[aria-modal="true"]` elements plus native modal `<dialog>`s. */
  modalCount: number;
  /** Overlay claims open in the view's UI store, mirrored onto `<html>`. */
  overlayClaims: number;
  /** `html[data-dragging]`, stamped for the length of a panel drag. */
  dragging: boolean;
  /** `document.visibilityState`, or "other". */
  visibility: string;
  focused: boolean;
  /**
   * What `elementFromPoint` returned at the viewport centre: an observation,
   * not proof of what a click there would reach. `tag` is a standard tag name,
   * "custom-element" or "other"; `role` appears only for layer roles such as
   * "dialog". `coversViewport` is whether the element spans 90% of the viewport.
   */
  centerHit: { tag: string; role?: string; coversViewport: boolean } | null;
}

/**
 * Payload for starting an install job. Either an agent CLI (resolved through
 * the agent registry) or a baseline prerequisite (resolved through
 * `getBaselinePrerequisites()`). The renderer names a target; it never supplies
 * commands — main owns the mapping from name to command in both cases.
 */
export type AgentInstallPayload = {
  /** Index of the install method to use (defaults to 0) */
  methodIndex?: number;
  /** Unique job identifier for progress correlation */
  jobId: string;
} & (
  | { agentId: string; prerequisiteTool?: never }
  | {
      /** Baseline prerequisite tool name, e.g. "git". Main-side allowlisted. */
      prerequisiteTool: string;
      agentId?: never;
    }
);

/** Result of an agent install job */
export interface AgentInstallResult {
  success: boolean;
  exitCode: number | null;
  error?: string;
}

/** Progress event streamed during agent install */
export interface AgentInstallProgressEvent {
  jobId: string;
  chunk: string;
  stream: "stdout" | "stderr";
}

/**
 * Lightweight enrichment payload for the "Report issue" deeplink. Fetched
 * synchronously at click time — must NOT call the slow diagnostics collector
 * (which spawns subprocesses and runs up to 5s per section). Encoded into
 * the GitHub URL body as collapsible `<details>` sections, gated by the
 * Sentry consent state on the renderer side.
 */
export interface ReportIssueEnrichment {
  /** Compact pre-formatted system snapshot (one short line per fact). */
  systemInfo: string;
  /**
   * Up to 10 most-recent action breadcrumbs (oldest first). Already
   * scrubbed at storage time via `safeArgs`; the URL formatter trims them
   * further to fit the budget.
   */
  recentActions: import("./crashRecovery.js").ActionBreadcrumb[];
}

/** Status of the installed Daintree CLI tool */
export interface CliInstallStatus {
  /** Whether the CLI script is installed */
  installed: boolean;
  /** Whether the installed CLI is current (symlink target or file contents match the bundled source) */
  upToDate: boolean;
  /** Absolute path where the CLI is installed */
  path: string;
}
