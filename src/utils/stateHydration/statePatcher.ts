import type { PanelKind, AgentState } from "@/types";
import { presetLauncherId } from "@shared/utils/agentPresetLauncher";
import {
  coerceAgentState,
  coerceApprovalKind,
  coerceWaitingReason,
  type AgentId,
  type ApprovalKind,
  type WaitingReason,
} from "@shared/types/agent";
import type { BrowserHistory } from "@shared/types/browser";
import type {
  FileViewMode,
  DiffSource,
  FileBrowserSortDirection,
  FileBrowserSortKey,
  FileBrowserTreeSnapshot,
  PanelExitBehavior,
  PanelRestoreRecovery,
  PanelTitleMode,
  RestoreRecoveryReason,
  SessionLostReason,
  SettingsRecipeRef,
  TerminalFirstPrompt,
  TerminalRestoreProvenance,
  TerminalSpawnSource,
} from "@shared/types/panel";
import type { GitStatus } from "@shared/types/git";
import type { AddPanelOptionsBase } from "@shared/types/addPanelOptions";
import type { UpdateInstalledObservation } from "@shared/types/ipc/agent";
import type { ResumeOnRestart } from "@shared/types/agentSettings";
import { getAgentConfig, sanitizeAgentEnv } from "@/config/agents";
import {
  isAccountId,
  keepPaneAccount,
  liveProcessAccount,
  paneAccountEnv,
} from "@shared/utils/agentAccounts";
import { canSelectAgentModel } from "@shared/config/agentRegistry";
import type { AgentPreset } from "@/config/agents";
import {
  generateAgentCommand,
  buildAgentLaunchFlags,
  buildResumeCommand,
  buildResumeLatestCommand,
  buildLaunchCommandFromFlags,
  mintAssignedSessionId,
  assignFreshSession,
  getPluginBypassArgHistory,
  reconcilePermissionFlags,
  reconcileDecorationFlags,
  reconcileInlineModeFlag,
  resolveEffectivePermissionLevel,
  userPermissionArgs,
  resolveKeepDecorations,
} from "@shared/types";
import { inferKind as inferKindShared } from "@shared/utils/inferPanelKind";
import { readSpawnProvenance } from "@shared/utils/scheduledRunProvenance";
import { envHasSettingReference, readSettingsRecipe } from "@shared/utils/pluginSettingReference";
import { readConversationStore } from "@shared/utils/conversationStore";
import { extractSystemPromptArgs } from "@shared/utils/agentSystemPrompt";
import {
  appendCallerLaunchFlagsToCommand,
  readCallerLaunchFlags,
  splitCallerLaunchFlags,
} from "@shared/utils/callerLaunchFlags";
// Re-exported rather than defined here: main counts the agent panels a project
// would restore (#11801) and has to resolve identity by the same rule this
// respawn path does, so the rule lives somewhere both processes can reach.
export {
  resolveAgentId,
  inferAgentIdFromTitle,
  resolveRespawnAgentId,
} from "@shared/utils/savedAgentIdentity";
import {
  resolveAgentId,
  inferAgentIdFromTitle,
  resolveRespawnAgentId,
} from "@shared/utils/savedAgentIdentity";
import { isAbsolute } from "@shared/utils/path";
import {
  getPanelKindConfig,
  panelKindIsDockable,
  type PersistedPanelKindRef,
} from "@shared/config/panelKindRegistry";
import { restoredExtensionStateVersion } from "@shared/utils/panelExtensionState";
import { getDeserializer } from "@/config/panelKindSerialisers";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { resolveAgentRuntimeSettings } from "@/utils/agentRuntimeSettings";
import { sanitizeConversationCwd, sanitizeRestoreRecovery } from "@/utils/restoreRecovery";
import {
  readLastSeen,
  readStopObservation,
  sanitizeAgentObservation,
  sanitizeLiveRestoreProvenance,
} from "@shared/utils/restoreProvenance";
import { sanitizeScratchpad } from "@/lib/terminalScratchpad";
import { sanitizeFirstPrompt } from "@shared/utils/firstPrompt";

/**
 * Args for building addPanel options from hydration data.
 * Uses AddPanelOptionsBase (flat) rather than the discriminated union because
 * hydration builders construct args dynamically based on saved state,
 * mixing fields from different panel kinds.
 */
export interface AddTerminalArgs extends AddPanelOptionsBase {
  cwd: string;
  location?: "grid" | "dock" | "background";
  browserUrl?: string;
  browserHistory?: BrowserHistory;
  browserZoom?: number;
  browserConsoleOpen?: boolean;
  createdAt?: number;
  devCommand?: string;
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
  devServerUrl?: string | null;
  devServerError?: { type: string; message: string } | null;
  devServerTerminalId?: string | null;
  devPreviewConsoleOpen?: boolean;
  devPreviewConsoleTab?: "output" | "console" | "diagnostics";
  viewportPreset?: string;
  viewportRotated?: boolean;
  viewportDpr?: 1 | 2 | 3;
  viewportFit?: boolean;
  previewsResourceEndpoint?: boolean;
  devPreviewScrollPosition?: { url: string; scrollY: number };
  filePath?: string;
  fileViewMode?: FileViewMode;
  fileStatus?: GitStatus;
  diffSource?: DiffSource;
  baseBranch?: string;
  browserSelectedPath?: string;
  browserExpandedPaths?: string[];
  browserHideDotfiles?: boolean;
  browserRootPath?: string;
  browserSidebarCollapsed?: boolean;
  browserViewerCollapsed?: boolean;
  browserTreeSnapshot?: FileBrowserTreeSnapshot;
  browserSidebarWidth?: number;
  browserWorkspaceRooted?: boolean;
  browserSortKey?: FileBrowserSortKey;
  browserSortDirection?: FileBrowserSortDirection;
  /**
   * Preserved user-initiated focus timestamp from the saved snapshot. The
   * post-hydration focus picker in `useAppHydration` reads this off
   * `panelsById[id]` to pick the active worktree's most-recently-focused
   * panel, so the data must survive the save→restore round-trip
   * (#9933). Conditional on being a valid finite > 0 value; never
   * defaults to `Date.now()` here — the restore path must reflect the
   * user's last actual focus, not the current boot time.
   */
  lastActiveAt?: number;
}

export interface SavedTerminalData {
  id: string;
  kind?: PanelKind;
  /** Legacy persisted discriminator — read-only migration field, never written. */
  type?: string;
  /** Legacy persisted agent hint — superseded by launchAgentId. Read at hydration boundary only. */
  agentId?: string;
  launchAgentId?: string;
  title?: string;
  /** Title ownership rung persisted with the snapshot — restoring it is what keeps preset/user titles pinned across restart (#10738). */
  titleMode?: PanelTitleMode;
  /** The persona emoji the person gave the panel (#16213); main normalized it on read. */
  displayEmoji?: string;
  cwd?: string;
  worktreeId?: string;
  location?: string;
  backgroundRestoreLocation?: string;
  pendingDockWorktreeId?: string | null;
  command?: string;
  isInputLocked?: boolean;
  browserUrl?: string;
  browserHistory?: BrowserHistory;
  browserZoom?: number;
  browserConsoleOpen?: boolean;
  createdAt?: number;
  devCommand?: string;
  devPreviewConsoleOpen?: boolean;
  devPreviewConsoleTab?: "output" | "console" | "diagnostics";
  viewportPreset?: string;
  viewportRotated?: boolean;
  viewportDpr?: 1 | 2 | 3;
  viewportFit?: boolean;
  previewsResourceEndpoint?: boolean;
  devPreviewScrollPosition?: { url: string; scrollY: number };
  filePath?: string;
  /** Untrusted on-disk string — sanitized to FileViewMode at the deserializer boundary. */
  fileViewMode?: string;
  /** Legacy pre-file-panel field name for filePath. */
  markdownFilePath?: string;
  /** Legacy pre-file-panel field name for fileViewMode (untrusted on-disk string). */
  markdownViewMode?: string;
  /** Untrusted on-disk strings — sanitized at the diff deserializer boundary. */
  fileStatus?: string;
  diffSource?: string;
  baseBranch?: string;
  /**
   * Untrusted on-disk JSON — the snapshot schema passes unknown keys through,
   * so these are typed `unknown` and sanitized at the file-browser deserializer
   * boundary rather than trusted as their eventual shapes.
   */
  browserSelectedPath?: unknown;
  browserExpandedPaths?: unknown;
  browserHideDotfiles?: unknown;
  browserRootPath?: unknown;
  browserSidebarCollapsed?: unknown;
  browserViewerCollapsed?: unknown;
  browserTreeSnapshot?: unknown;
  browserSidebarWidth?: unknown;
  browserWorkspaceRooted?: unknown;
  browserSortKey?: unknown;
  browserSortDirection?: unknown;
  exitBehavior?: PanelExitBehavior;
  agentSessionId?: string;
  agentLaunchFlags?: string[];
  callerLaunchFlags?: string[];
  agentModelId?: string;
  agentPresetId?: string;
  agentPresetColor?: string;
  originalPresetId?: string;
  /**
   * Surface that spawned this terminal, stamped once at creation (#12419).
   * Both hydration ingresses normalize it against the union before it reaches
   * the renderer — `TerminalSnapshotSchema` for per-project state and
   * `AppStateTerminalEntrySchema` for the legacy global migration/fallback —
   * so it is trusted here the same way `titleMode` is.
   */
  spawnedBy?: TerminalSpawnSource;
  /** Untrusted on-disk value (#15977), read with `spawnedBy` through `readSpawnProvenance`. */
  scheduledRun?: unknown;
  /**
   * Caller-resolved launch env captured at launch time (#10922). Preferred over
   * live preset re-resolution on respawn so a restored session replays the same
   * provider environment it launched with. Typed as `unknown`-valued because it
   * is untrusted on-disk JSON — sanitized via `sanitizeAgentEnv` at the read
   * boundary before use.
   */
  env?: Record<string, unknown>;
  /** Untrusted on-disk value (#18546) — read through `savedSettingsRecipe`. */
  settingsRecipe?: unknown;
  /** Untrusted on-disk value (#16040) — read through `readAccountId`. */
  agentAccountId?: unknown;
  /** The launcher the pane ran through (#18595), kept when its preset is gone so the host refuses it. */
  agentLauncherPresetId?: string;
  isUsingFallback?: boolean;
  fallbackChainIndex?: number;
  /** Untrusted on-disk values (#12434) — sanitized in `restoreRecovery.ts`. */
  conversationCwd?: unknown;
  /** Untrusted on-disk value (#17087) — read through `readConversationStore`. */
  conversationStore?: unknown;
  restoreRecovery?: unknown;
  /** Untrusted on-disk value (#12835) — sanitized via `sanitizeScratchpad`. */
  scratchpad?: unknown;
  /** Untrusted on-disk value (#14592) — sanitized via `sanitizeFirstPrompt`. */
  firstPrompt?: unknown;
  /**
   * Untrusted on-disk values (#14017), sanitized in `restoreProvenance.ts` and
   * {@link readLaunchedByPluginId}. The saved `agentState` pair is never read as
   * an observation: it also carries the renderer's overlays and guesses.
   */
  restoreProvenance?: unknown;
  lastAgentObservation?: unknown;
  /** Untrusted on-disk value (#17886), sanitized in `restoreProvenance.ts`. */
  stopObservation?: unknown;
  launchedByPluginId?: unknown;
  holdOnRestart?: unknown;
  /** Untrusted on-disk value (#15941), read through {@link sanitizeSavedExitCode}. */
  exitCode?: unknown;
  /** @deprecated pre-#5459 legacy key; read-only fallback, never written. */
  agentFlavorId?: string;
  /** @deprecated pre-#5459 legacy key; read-only fallback, never written. */
  agentFlavorColor?: string;
  extensionState?: Record<string, unknown>;
  /** Version {@link extensionState} was persisted at (#12280). */
  extensionStateVersion?: number;
  pluginId?: string;
  /**
   * Portable identity of a plugin-contributed kind (#12280). Restore qualifies
   * it against the project being restored into; a snapshot written before the
   * field existed carries the qualification inside `kind` instead.
   */
  kindRef?: PersistedPanelKindRef;
  /**
   * User-initiated focus timestamp from the saved snapshot. Read at the
   * hydration boundary and propagated to the live panel via the
   * `AddTerminalArgs.lastActiveAt` field (#9933), so the post-hydration
   * focus picker in `useAppHydration` can pick the active worktree's
   * most-recently-focused panel. Without this field, the picker falls
   * back to first-in-`panelIds`-order and silently regresses to the
   * pre-#9933 behavior the issue was meant to fix.
   */
  lastActiveAt?: number;
}

function readPresetId(saved: SavedTerminalData): string | undefined {
  return saved.agentPresetId ?? saved.agentFlavorId;
}

function readPresetColor(saved: SavedTerminalData): string | undefined {
  return saved.agentPresetColor ?? saved.agentFlavorColor;
}

/** The pane's account, only beside the saved env that holds its folder (#16040). */
function readAccountId(saved: SavedTerminalData): string | undefined {
  return isAccountId(saved.agentAccountId) && sanitizeAgentEnv(saved.env)
    ? saved.agentAccountId
    : undefined;
}

/**
 * A reconnected pane's launch env and account: the account its running process
 * reports, over a snapshot saved before it or without one (#18598).
 */
function reconnectedAccount(
  launchAgentId: string | undefined,
  saved: SavedTerminalData,
  live: { agentAccountId?: string; agentAccountDir?: string }
): Pick<AddTerminalArgs, "env" | "agentAccountId"> {
  const env = sanitizeAgentEnv(saved.env);
  return (
    liveProcessAccount(launchAgentId, live, env) ?? {
      env,
      agentAccountId: readAccountId(saved),
    }
  );
}

/**
 * The launch env a respawn replays: the saved one whole (#10922), else the one
 * resolved now. A saved env of nothing but the account's folder may be all a
 * pane adopted without a snapshot had (#18598), so it says nothing of the
 * preset's env and goes over the resolved one instead of replacing it.
 */
function respawnEnv(
  agentId: string | undefined,
  saved: SavedTerminalData,
  resolvedEnv: Record<string, string> | undefined
): Record<string, string> | undefined {
  const env = sanitizeAgentEnv(saved.env);
  if (!env) return resolvedEnv;
  const pane = { agentAccountId: readAccountId(saved), env };
  return Object.keys(env).length === 1 && paneAccountEnv(agentId, pane)
    ? keepPaneAccount(resolvedEnv, agentId, pane)
    : env;
}

/** The recipe step the saved env's setting references resolve against, only beside them (#18546). */
function savedSettingsRecipe(saved: SavedTerminalData): SettingsRecipeRef | undefined {
  return envHasSettingReference(sanitizeAgentEnv(saved.env))
    ? readSettingsRecipe(saved.settingsRecipe)
    : undefined;
}

// Backend snapshots carry the waiting reason so re-created views keep their
// attention indicators (approval/question/error) across LRU eviction and
// reconnect. Gated on the coerced state so a stale reason never survives a
// non-waiting restore.
function restoredWaitingReason(t: {
  agentState?: AgentState;
  waitingReason?: WaitingReason;
}): WaitingReason | undefined {
  return coerceAgentState(t.agentState) === "waiting"
    ? coerceWaitingReason(t.waitingReason)
    : undefined;
}

/** The selector a restored approval wait shows, read off the same snapshot as its reason (#18170). */
function restoredApprovalKind(t: {
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  approvalKind?: ApprovalKind;
}): ApprovalKind | undefined {
  return restoredWaitingReason(t) === "approval" ? coerceApprovalKind(t.approvalKind) : undefined;
}

interface BackendTerminalData {
  id: string;
  kind?: PanelKind;
  launchAgentId?: string;
  title?: string;
  titleMode?: PanelTitleMode;
  /** The host observes an agent's titles (#18369); a pane rebuilt here starts with its label. */
  lastObservedTitle?: string;
  cwd: string;
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  activityTier?: "active" | "background";
  agentSessionId?: string;
  agentLaunchFlags?: string[];
  agentModelId?: string;
  agentPresetId?: string;
  agentPresetColor?: string;
  originalAgentPresetId?: string;
  agentAccountId?: string;
  agentAccountDir?: string;
  agentLauncherPresetId?: string;
  everDetectedAgent?: boolean;
  /**
   * Observed respawn count for the live PTY (#12535). Absent when unobserved —
   * never read absence as zero.
   */
  agentIncarnation?: number;
  updateInstalled?: UpdateInstalledObservation;
  detectedAgentId?: AgentId;
  detectedProcessId?: string;
  /** False once the host's record outlived its process. */
  hasPty?: boolean;
}

interface ReconnectedTerminalData {
  id?: string;
  kind?: PanelKind;
  launchAgentId?: string;
  title?: string;
  titleMode?: PanelTitleMode;
  lastObservedTitle?: string;
  cwd?: string;
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  activityTier?: "active" | "background";
  agentSessionId?: string;
  agentLaunchFlags?: string[];
  agentModelId?: string;
  agentPresetId?: string;
  agentPresetColor?: string;
  originalAgentPresetId?: string;
  agentAccountId?: string;
  agentAccountDir?: string;
  agentLauncherPresetId?: string;
  everDetectedAgent?: boolean;
  /**
   * Observed respawn count for the live PTY (#12535). Absent when unobserved —
   * never read absence as zero.
   */
  agentIncarnation?: number;
  updateInstalled?: UpdateInstalledObservation;
  detectedAgentId?: AgentId;
  detectedProcessId?: string;
}

interface AgentSettingsData {
  agents?: Record<string, Record<string, unknown>>;
  globalSkipPermissions?: boolean;
  pluginBypassArgHistory?: Record<string, string[][]>;
}

export const inferKind: (saved: SavedTerminalData, projectId?: string | null) => PanelKind =
  inferKindShared;

function resolveSavedCwd(savedCwd: string | undefined, projectRoot: string): string {
  if (savedCwd && isAbsolute(savedCwd)) return savedCwd;
  return projectRoot || "";
}

/**
 * Normalize a kind value for hydration builders. Legacy `"agent"` values
 * (from persisted state written before the kind collapse) migrate to
 * `"terminal"`. Missing/unknown values fall through to `"terminal"`, matching
 * the previous fallback behavior for PTY panels.
 */
function normalizePtyKind(kind: PanelKind | undefined): PanelKind {
  if (!kind || kind === "agent") return "terminal";
  return kind;
}

function readLaunchedByPluginId(saved: SavedTerminalData): string | undefined {
  const value = saved.launchedByPluginId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The plugin hold and its owner (#14017), carried by every path that brings a
 * saved pane back, so a reconnect or a second restart doesn't drop either.
 */
function pluginHoldArgs(
  saved: SavedTerminalData
): Pick<AddTerminalArgs, "launchedByPluginId" | "holdOnRestart"> {
  return {
    launchedByPluginId: readLaunchedByPluginId(saved),
    holdOnRestart: saved.holdOnRestart === true ? true : undefined,
  };
}

/**
 * Validate a `lastActiveAt` timestamp from a saved snapshot before
 * propagating it to the live panel via `AddTerminalArgs.lastActiveAt`
 * (#9933). Mirrors the rejection rule in `panelRestorePhase.ts:109`:
 * `Number.isFinite && > 0`. Returns `undefined` for any other value
 * (NaN, ±Infinity, <= 0, missing) so a corrupted persisted value can't
 * silently seed the post-hydration focus picker with a sentinel that
 * would always win (e.g. `Number.MAX_SAFE_INTEGER` from a buggy writer).
 */
/** A saved exit code is any integer a process can report; anything else was never one. */
export function sanitizeSavedExitCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function sanitizeLastActiveAt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

/**
 * The snapshot's caller flags (#13046), kept only while the flag list a
 * reconnect actually adopts still ends with them — Main doesn't track them, so
 * a live list that diverged from the snapshot can't be trusted to carry them.
 */
function callerLaunchFlagsFor(
  flags: string[] | undefined,
  saved: SavedTerminalData
): string[] | undefined {
  const caller = readCallerLaunchFlags(flags, saved.callerLaunchFlags);
  return caller.length > 0 ? caller : undefined;
}

/**
 * The launcher a live pane ran through (#18595), from the side its preset is
 * taken from so the two never disagree. The process knows best about a preset
 * both name, which may have gained its launcher since the pane was saved.
 */
function reconnectedLauncherPresetId(
  saved: SavedTerminalData,
  live: { agentPresetId?: string; agentLauncherPresetId?: string }
): string | undefined {
  const savedPresetId = readPresetId(saved);
  return savedPresetId === undefined || savedPresetId === live.agentPresetId
    ? live.agentLauncherPresetId
    : saved.agentLauncherPresetId;
}

export function buildArgsForBackendTerminal(
  backendTerminal: BackendTerminalData,
  saved: SavedTerminalData,
  projectRoot: string
): AddTerminalArgs {
  const cwd = backendTerminal.cwd || projectRoot || "";
  // Fall back to saved.launchAgentId when the backend record lost it (e.g. PTY-host
  // restart before persistence flushed) — mirrors buildArgsForReconnectedFallback.
  // Also fall back to legacy saved.agentId for on-disk state written before this migration.
  const savedLaunchAgentId =
    saved.launchAgentId ?? (saved.type === "claude" ? "claude" : saved.agentId);
  let launchAgentId = resolveAgentId(backendTerminal.launchAgentId, savedLaunchAgentId);
  launchAgentId = inferAgentIdFromTitle(
    backendTerminal.title,
    backendTerminal.kind,
    launchAgentId,
    backendTerminal.id,
    "Backend"
  );

  const location = (saved.location === "dock" ? "dock" : "grid") as "grid" | "dock";
  const isDevPreview = backendTerminal.kind === "dev-preview";
  const devCommand = isDevPreview ? saved.command?.trim() : undefined;
  // The host keeps a shell that once ran an agent after a clean exit, with no
  // process left (#15941): it reattaches showing the exit it saved, not live.
  const restoredExitCode =
    backendTerminal.hasPty === false && !isDevPreview && launchAgentId === undefined
      ? sanitizeSavedExitCode(saved.exitCode)
      : undefined;

  return {
    kind: normalizePtyKind(backendTerminal.kind),
    launchAgentId,
    title: saved.title ?? backendTerminal.title,
    titleMode: saved.titleMode ?? backendTerminal.titleMode,
    ...(saved.displayEmoji && { displayEmoji: saved.displayEmoji }),
    ...(backendTerminal.lastObservedTitle && {
      lastObservedTitle: backendTerminal.lastObservedTitle,
    }),
    cwd,
    worktreeId: saved.worktreeId,
    location,
    existingId: backendTerminal.id,
    ...(restoredExitCode !== undefined && { restoredExitCode }),
    agentState: coerceAgentState(backendTerminal.agentState),
    waitingReason: restoredWaitingReason(backendTerminal),
    approvalKind: restoredApprovalKind(backendTerminal),
    lastStateChange: backendTerminal.lastStateChange,
    devCommand,
    browserUrl: isDevPreview ? saved.browserUrl : undefined,
    browserHistory: isDevPreview ? saved.browserHistory : undefined,
    browserZoom: isDevPreview ? saved.browserZoom : undefined,
    devPreviewConsoleOpen: isDevPreview ? saved.devPreviewConsoleOpen : undefined,
    devPreviewConsoleTab:
      isDevPreview &&
      (saved.devPreviewConsoleTab === "console" ||
        saved.devPreviewConsoleTab === "output" ||
        saved.devPreviewConsoleTab === "diagnostics")
        ? saved.devPreviewConsoleTab
        : undefined,
    devPreviewScrollPosition: isDevPreview ? saved.devPreviewScrollPosition : undefined,
    exitBehavior: saved.exitBehavior,
    agentSessionId: backendTerminal.agentSessionId ?? saved.agentSessionId,
    agentLaunchFlags: backendTerminal.agentLaunchFlags ?? saved.agentLaunchFlags,
    callerLaunchFlags: callerLaunchFlagsFor(
      backendTerminal.agentLaunchFlags ?? saved.agentLaunchFlags,
      saved
    ),
    agentModelId: backendTerminal.agentModelId ?? saved.agentModelId,
    // Snapshot-only: the renderer never reads provenance back from Main, so
    // there is no live value to prefer here the way `agentModelId` does
    // (#12419). The source and its scheduled run come back as a pair (#15977).
    ...readSpawnProvenance(saved.spawnedBy, saved.scheduledRun),
    everDetectedAgent: backendTerminal.everDetectedAgent,
    agentIncarnation: backendTerminal.agentIncarnation,
    updateInstalled: backendTerminal.updateInstalled,
    detectedAgentId: backendTerminal.detectedAgentId,
    detectedProcessId: backendTerminal.detectedProcessId,
    agentPresetId: readPresetId(saved) ?? backendTerminal.agentPresetId,
    agentPresetColor: readPresetColor(saved) ?? backendTerminal.agentPresetColor,
    originalPresetId:
      saved.originalPresetId ??
      backendTerminal.originalAgentPresetId ??
      readPresetId(saved) ??
      backendTerminal.agentPresetId,
    agentLauncherPresetId: reconnectedLauncherPresetId(saved, backendTerminal),
    // A live pane that was already relaunched away from its conversation's
    // folder keeps pointing lookups at that folder (#12434).
    conversationCwd: sanitizeConversationCwd(saved.conversationCwd),
    // And in the account folder it was written under (#17087).
    conversationStore: readConversationStore(saved.conversationStore),
    // Carry the captured launch env forward so a reconnect (project switch /
    // renderer reload to a still-live PTY) re-serializes the snapshot WITH env,
    // instead of dropping it and reintroducing the provider swap on the next
    // full restart (#10922). Not used to spawn here — the PTY already has it.
    ...reconnectedAccount(launchAgentId, saved, backendTerminal),
    settingsRecipe: savedSettingsRecipe(saved),
    isUsingFallback: saved.isUsingFallback,
    fallbackChainIndex: saved.fallbackChainIndex,
    extensionState: saved.extensionState,
    extensionStateVersion: restoredExtensionStateVersion(saved),
    pluginId: saved.pluginId,
    // The PTY outlived the view, so this is the same process restore last
    // rebuilt, if it rebuilt it at all — kept as it was, never restamped.
    restoreProvenance: sanitizeLiveRestoreProvenance(saved.restoreProvenance),
    lastAgentObservation:
      readLastSeen(backendTerminal.agentState, backendTerminal.lastStateChange) ??
      sanitizeAgentObservation(saved.lastAgentObservation),
    ...pluginHoldArgs(saved),
    lastActiveAt: sanitizeLastActiveAt(saved.lastActiveAt),
    scratchpad: sanitizeScratchpad(saved.scratchpad),
    firstPrompt: sanitizeFirstPrompt(saved.firstPrompt),
  };
}

export function buildArgsForReconnectedFallback(
  reconnectedTerminal: ReconnectedTerminalData,
  saved: SavedTerminalData,
  projectRoot: string
): AddTerminalArgs {
  const cwd = reconnectedTerminal.cwd || saved.cwd || projectRoot || "";
  // Migrate legacy on-disk agentId/type to launchAgentId at the read boundary.
  const savedLaunchAgentId =
    saved.launchAgentId ?? (saved.type === "claude" ? "claude" : saved.agentId);
  let launchAgentId = resolveAgentId(reconnectedTerminal.launchAgentId, savedLaunchAgentId);

  const reconnectedKind = reconnectedTerminal.kind ?? saved.kind;
  launchAgentId = inferAgentIdFromTitle(
    reconnectedTerminal.title ?? saved.title,
    reconnectedKind,
    launchAgentId,
    saved.id,
    "Reconnected"
  );

  const location = (saved.location === "dock" ? "dock" : "grid") as "grid" | "dock";
  const isDevPreview = reconnectedKind === "dev-preview";
  const devCommand = isDevPreview ? saved.command?.trim() : undefined;

  return {
    kind: normalizePtyKind(reconnectedKind),
    launchAgentId,
    title: saved.title ?? reconnectedTerminal.title,
    titleMode: saved.titleMode ?? reconnectedTerminal.titleMode,
    ...(saved.displayEmoji && { displayEmoji: saved.displayEmoji }),
    ...(reconnectedTerminal.lastObservedTitle && {
      lastObservedTitle: reconnectedTerminal.lastObservedTitle,
    }),
    cwd,
    worktreeId: saved.worktreeId,
    location,
    existingId: reconnectedTerminal.id,
    agentState: coerceAgentState(reconnectedTerminal.agentState),
    waitingReason: restoredWaitingReason(reconnectedTerminal),
    approvalKind: restoredApprovalKind(reconnectedTerminal),
    lastStateChange: reconnectedTerminal.lastStateChange,
    devCommand,
    browserUrl: isDevPreview ? saved.browserUrl : undefined,
    browserHistory: isDevPreview ? saved.browserHistory : undefined,
    browserZoom: isDevPreview ? saved.browserZoom : undefined,
    devPreviewConsoleOpen: isDevPreview ? saved.devPreviewConsoleOpen : undefined,
    devPreviewConsoleTab:
      isDevPreview &&
      (saved.devPreviewConsoleTab === "console" ||
        saved.devPreviewConsoleTab === "output" ||
        saved.devPreviewConsoleTab === "diagnostics")
        ? saved.devPreviewConsoleTab
        : undefined,
    devPreviewScrollPosition: isDevPreview ? saved.devPreviewScrollPosition : undefined,
    exitBehavior: saved.exitBehavior,
    agentSessionId: reconnectedTerminal.agentSessionId ?? saved.agentSessionId,
    agentLaunchFlags: reconnectedTerminal.agentLaunchFlags ?? saved.agentLaunchFlags,
    callerLaunchFlags: callerLaunchFlagsFor(
      reconnectedTerminal.agentLaunchFlags ?? saved.agentLaunchFlags,
      saved
    ),
    agentModelId: reconnectedTerminal.agentModelId ?? saved.agentModelId,
    // Snapshot-only: the renderer never reads provenance back from Main, so
    // there is no live value to prefer here the way `agentModelId` does
    // (#12419). The source and its scheduled run come back as a pair (#15977).
    ...readSpawnProvenance(saved.spawnedBy, saved.scheduledRun),
    everDetectedAgent: reconnectedTerminal.everDetectedAgent,
    agentIncarnation: reconnectedTerminal.agentIncarnation,
    updateInstalled: reconnectedTerminal.updateInstalled,
    detectedAgentId: reconnectedTerminal.detectedAgentId,
    detectedProcessId: reconnectedTerminal.detectedProcessId,
    agentPresetId: readPresetId(saved) ?? reconnectedTerminal.agentPresetId,
    agentPresetColor: readPresetColor(saved) ?? reconnectedTerminal.agentPresetColor,
    originalPresetId:
      saved.originalPresetId ??
      reconnectedTerminal.originalAgentPresetId ??
      readPresetId(saved) ??
      reconnectedTerminal.agentPresetId,
    agentLauncherPresetId: reconnectedLauncherPresetId(saved, reconnectedTerminal),
    conversationCwd: sanitizeConversationCwd(saved.conversationCwd),
    conversationStore: readConversationStore(saved.conversationStore),
    // Carry the captured launch env forward so a reconnect re-serializes the
    // snapshot WITH env rather than dropping it and reintroducing the provider
    // swap on the next full restart (#10922). Not used to spawn — PTY has it.
    ...reconnectedAccount(launchAgentId, saved, reconnectedTerminal),
    settingsRecipe: savedSettingsRecipe(saved),
    isUsingFallback: saved.isUsingFallback,
    fallbackChainIndex: saved.fallbackChainIndex,
    extensionState: saved.extensionState,
    extensionStateVersion: restoredExtensionStateVersion(saved),
    pluginId: saved.pluginId,
    restoreProvenance: sanitizeLiveRestoreProvenance(saved.restoreProvenance),
    lastAgentObservation:
      readLastSeen(reconnectedTerminal.agentState, reconnectedTerminal.lastStateChange) ??
      sanitizeAgentObservation(saved.lastAgentObservation),
    ...pluginHoldArgs(saved),
    lastActiveAt: sanitizeLastActiveAt(saved.lastActiveAt),
    scratchpad: sanitizeScratchpad(saved.scratchpad),
    firstPrompt: sanitizeFirstPrompt(saved.firstPrompt),
  };
}

export interface BuildArgsForRespawnOptions {
  resolvedAgentBaseCommand?: string;
  /**
   * False when a sibling pane already owns this agent+cwd's single resume-latest
   * slot, or when something else in that directory already holds a session the
   * fallback would resolve to (#11461).
   */
  allowResumeLatest?: boolean;
  /**
   * False when a sibling pane owns the exact `agentSessionId` this snapshot
   * carries (#11461). Two panes can persist one session id — that is what the
   * collision this guards against leaves behind — and replaying both would put
   * two writers on one transcript, so the loser resumes nothing.
   */
  allowSessionIdResume?: boolean;
  /**
   * The session the agent's resume-latest fallback would itself have resolved
   * to, looked up before this call (#12178). Present only for a pane that was
   * actually going to use that fallback, so it upgrades `codex resume --last`
   * to `codex resume <id>`: the same conversation, but named — which puts the id
   * on the pane from the moment the PTY exists instead of leaving it for a
   * teardown to observe, the way it was lost in the first place.
   *
   * Undefined whenever the lookup found nothing, could not choose, or failed;
   * the fallback then runs exactly as it does today.
   */
  resolvedResumeLatestSessionId?: string;
  /**
   * The cold-launch decision for an agent that resumes across directories
   * (#12434), made by the caller from the pane's worktree filing. Present means
   * a conversation restore can't name safely is HELD for recovery rather than
   * started fresh; absent keeps today's behaviour for every other agent.
   */
  coldLaunch?: {
    /** Where the process starts — the destination worktree for a moved pane. */
    cwd: string;
    /**
     * Where the conversation began, when that is not `cwd`. Resume-latest is
     * scoped to the launch directory, so it is never used while this is set:
     * in a fresh worktree it finds nothing, or someone else's conversation.
     */
    conversationCwd?: string;
    /** No verified directory to run in — hold even an uncontested exact id. */
    awaitingDestination?: boolean;
    /** The worktree list's own spelling of the filing, when it differs from the snapshot's. */
    worktreeId?: string;
  };
  /**
   * The "Resume agents after restart" setting (#13509). Anything but `"always"`
   * holds an agent pane that would otherwise launch, keeping the conversation
   * it would have resumed on the hold. Absent means `"always"`.
   */
  resumeOnRestart?: ResumeOnRestart;
  /**
   * When this restore pass began, stamped on every pane it rebuilds (#14017) so
   * panes from one pass share one time. Absent means now.
   */
  restoredAt?: number;
}

/**
 * The first prompt a respawned pane keeps (#14592). One that resumes or is held
 * carries on its run. One that starts over keeps a launch record only when it
 * runs the saved launch command again, which carries that prompt; a sent
 * prompt never rides a command, and a new conversation was never handed one.
 */
function restoredFirstPrompt(
  saved: SavedTerminalData,
  command: string | undefined,
  continuesRun: boolean
): TerminalFirstPrompt | undefined {
  const record = sanitizeFirstPrompt(saved.firstPrompt);
  if (!record || continuesRun) return record;
  const savedCommand = saved.command?.trim();
  return record.via === "launch" && savedCommand && command === savedCommand ? record : undefined;
}

export function buildArgsForRespawn(
  saved: SavedTerminalData,
  kind: PanelKind,
  projectRoot: string,
  agentSettings: AgentSettingsData | undefined,
  /**
   * The saved id must not be reused — the original may still be live. True for a
   * timed-out reconnect, and for one refused because the id belongs to another
   * workspace (#11652).
   */
  mintFreshTerminalId: boolean,
  clipboardDirectory: string | undefined,
  projectPresetsByAgent?: Record<string, AgentPreset[]>,
  options?: BuildArgsForRespawnOptions
): AddTerminalArgs {
  const resolvedAgentBaseCommand = options?.resolvedAgentBaseCommand;
  const allowResumeLatest = options?.allowResumeLatest ?? true;
  const allowSessionIdResume = options?.allowSessionIdResume ?? true;
  // True once a resume this snapshot could have replayed was withheld on purpose.
  // `command` still holds `saved.command`, which is itself a resume command
  // whenever an earlier restore built one, so the suppressed paths below have to
  // rebuild it rather than inherit it — that would reinstate the very collision
  // the suppression exists to prevent.
  const resumeWithheld = Boolean(saved.agentSessionId) && !allowSessionIdResume;
  const effectiveAgentId = resolveRespawnAgentId(saved, kind);
  const coldLaunch = effectiveAgentId ? options?.coldLaunch : undefined;
  // A pane already held on a previous restore stays held until the user picks —
  // re-running the election could hand it a conversation it never chose. Any
  // agent can carry one since the resume setting can hold any agent (#13509).
  const savedRecovery = effectiveAgentId
    ? sanitizeRestoreRecovery(saved.restoreRecovery)
    : undefined;
  let restoreRecovery: PanelRestoreRecovery | undefined;

  const isAgentPanel = Boolean(effectiveAgentId);
  const agentId = effectiveAgentId;
  let command = saved.command?.trim() || undefined;
  // Set when we fall through to a fresh agent launch because no resume command
  // was available — the user's prior conversation is unreachable and we must
  // surface it rather than silently respawning a clean session (issue #9802).
  // The value names which of the causes below it was (#12182), so the banner
  // can say something more specific than "gone".
  let sessionLostOnRestore: SessionLostReason | undefined;
  // Session id this respawn will run under (#11782): the saved one when the
  // pane genuinely reattaches, a freshly minted one on every branch that gives
  // up and starts over, and undefined for agents that don't take an id at
  // launch. Recorded on the respawned panel so it reaches the terminal record
  // at spawn instead of depending on a teardown to observe it.
  let respawnSessionId: string | undefined;
  // The exact conversation this respawn would replay, which a hold by the
  // resume setting keeps so the pane can still resume it (#13509).
  let resumedSessionId: string | undefined;
  // True once the command is the agent's resume command, named or not (#14017).
  let resumed = false;
  let presetEnv: Record<string, string> | undefined;
  let preset: AgentPreset | undefined;
  // Bypass-reconciled launch flags (#10432); falls back to the raw saved flags
  // for non-agent panels that never enter the reconciliation branch below.
  let reconciledLaunchFlags: string[] | undefined;
  const savedPresetIdForRespawn = readPresetId(saved);
  const savedPresetColorForRespawn = readPresetColor(saved);
  let presetWasStale = false;
  // The caller's verbatim flags (#13046) sit out every reconcile and rebuild
  // below and are re-appended last to whatever flag set is kept.
  const { base: savedBaseFlags, caller: callerLaunchFlags } = splitCallerLaunchFlags(
    saved.agentLaunchFlags,
    saved.callerLaunchFlags
  );

  if (agentId) {
    const agentConfig = getAgentConfig(agentId);
    const baseCommand = resolvedAgentBaseCommand ?? agentConfig?.command ?? agentId;
    const baseEntry = agentSettings?.agents?.[agentId] ?? {};
    const shareClipboardDirectory = baseEntry.shareClipboardDirectory as boolean | undefined;
    const ccrPresets = useCcrPresetsStore.getState().ccrPresetsByAgent[agentId];
    const runtimeSettings = resolveAgentRuntimeSettings({
      agentId,
      presetId: savedPresetIdForRespawn,
      entry: baseEntry,
      ccrPresets,
      projectPresets: projectPresetsByAgent?.[agentId],
    });
    preset = runtimeSettings.preset;
    presetWasStale = !!savedPresetIdForRespawn && runtimeSettings.presetWasStale;
    const effectiveEntry = runtimeSettings.effectiveEntry;
    presetEnv = runtimeSettings.env;

    // Reconcile the persisted bypass flag against the current effective setting
    // (#10432, the "resume trap"): a snapshot captured while the global
    // skip-permissions switch was on must not carry the bypass flag forward
    // once it's toggled off, and vice-versa. Strip-and-re-add against the
    // current resolution so every restart/restore replays clean flags.
    const globalSkipPermissions = agentSettings?.globalSkipPermissions ?? false;
    const permissionLevel = resolveEffectivePermissionLevel(
      effectiveEntry,
      agentId,
      globalSkipPermissions
    );
    const rawPersistedFlags = presetWasStale ? undefined : saved.agentLaunchFlags;
    // A stale preset voids the captured flags, but not the caller's standing
    // instruction (#12431), which no setting can rebuild. It is carried into
    // every command the settings-derived branches below build, and so are the
    // caller's verbatim flags.
    const staleSystemPromptArgs = presetWasStale
      ? extractSystemPromptArgs(savedBaseFlags, agentId)
      : [];
    const hasPersistedFlags = Boolean(rawPersistedFlags && rawPersistedFlags.length > 0);
    // Reconcile the persisted snapshot against the live bypass resolution
    // (#10432): a snapshot must not carry a stale bypass token forward once the
    // global switch or per-agent choice is flipped. The screen-mode token is
    // brought to inline whatever the snapshot held (#16356), so a pane saved
    // with Grok's `--fullscreen` restores inline.
    const reconcileFlags = (base: string[]): string[] =>
      reconcileDecorationFlags(
        reconcileInlineModeFlag(
          reconcilePermissionFlags(base, agentId, permissionLevel, {
            bypassArgs: effectiveEntry.dangerousArgs,
            pluginBypassArgHistory: getPluginBypassArgHistory(agentSettings, agentId),
            userArgs: userPermissionArgs(effectiveEntry, preset?.args),
            carriedArgs: callerLaunchFlags,
          }),
          agentId
        ),
        agentId,
        resolveKeepDecorations(effectiveEntry)
      );
    // Reconcile only the flags actually captured: this drives the stored
    // snapshot and the from-flags rebuild, so it must NOT synthesize a flag set
    // out of nothing (that would mask the fresh-launch fallback).
    const persistedFlags = hasPersistedFlags
      ? [...reconcileFlags(savedBaseFlags), ...callerLaunchFlags]
      : rawPersistedFlags;
    reconciledLaunchFlags = persistedFlags;
    // Stored in place of the voided snapshot so the next restart still has the
    // instruction to replay: the same settings-derived set the fresh command
    // below is built from.
    if (presetWasStale && (staleSystemPromptArgs.length > 0 || callerLaunchFlags.length > 0)) {
      reconciledLaunchFlags = [
        ...reconcileFlags(
          buildAgentLaunchFlags(effectiveEntry, agentId, {
            modelId: saved.agentModelId,
            systemPromptArgs: staleSystemPromptArgs,
            globalSkipPermissions,
          })
        ),
        ...callerLaunchFlags,
      ];
    }
    // Resume commands prepend launch flags, so the bypass / inline tokens must be
    // injected even when no flags were captured — a session launched before
    // either feature existed should honour the current resolution (#10432, #10876).
    // Only diverges from persistedFlags in that inject-from-empty case, which is
    // also where a stale preset's standing instruction rides.
    // A stale preset's resume keeps the pane's explicit model and the caller's
    // flags too — the resumed CLI would otherwise fall back to its defaults.
    const injectedFromEmpty = presetWasStale
      ? [
          ...reconcileFlags([
            ...(saved.agentModelId && canSelectAgentModel(agentId)
              ? ["--model", saved.agentModelId]
              : []),
            ...staleSystemPromptArgs,
          ]),
          ...callerLaunchFlags,
        ]
      : reconcileFlags([]);
    const resumeFlags =
      !hasPersistedFlags && injectedFromEmpty.length > 0 ? injectedFromEmpty : persistedFlags;

    // A branch that abandons the saved conversation starts a new one, so it
    // mints its own id rather than replaying the snapshot's (#11782) — the CLI
    // rejects an id it has already issued. Only the settings-derived rebuilds
    // do this inline: the from-persisted-flags branches reproduce a captured
    // configuration, which an assigned id is deliberately not part of, so
    // theirs is added to the finished command below.
    const mintFreshSessionId = (): string | undefined => {
      respawnSessionId = mintAssignedSessionId(agentId);
      return respawnSessionId;
    };

    const buildFromPersistedFlags = () =>
      buildLaunchCommandFromFlags(baseCommand, agentId, persistedFlags as string[], {
        clipboardDirectory,
        shareClipboardDirectory,
      });

    // The durable command a held pane keeps: what "Start new" launches. Always
    // rebuilt — `saved.command` is itself a resume command whenever an earlier
    // restore built one — and assigns no id, since nothing launches yet.
    const buildHeldCommand = (): string =>
      hasPersistedFlags
        ? buildFromPersistedFlags()
        : agentSettings
          ? appendCallerLaunchFlagsToCommand(
              generateAgentCommand(baseCommand, effectiveEntry, agentId, {
                clipboardDirectory,
                modelId: saved.agentModelId,
                systemPromptArgs: staleSystemPromptArgs,
                presetArgs: preset?.args,
                globalSkipPermissions,
              }),
              callerLaunchFlags
            )
          : buildLaunchCommandFromFlags(baseCommand, agentId, injectedFromEmpty, {
              clipboardDirectory,
              shareClipboardDirectory,
            });

    if (savedRecovery) {
      restoreRecovery = coldLaunch?.awaitingDestination
        ? { ...savedRecovery, awaitingDestination: true }
        : savedRecovery;
    } else if (coldLaunch?.awaitingDestination) {
      const heldReason: RestoreRecoveryReason = resumeWithheld
        ? "sibling-owns-session-id"
        : !saved.agentSessionId && !allowResumeLatest
          ? "sibling-owns-resume-latest-slot"
          : "destination-unavailable";
      restoreRecovery = {
        reason: heldReason,
        ...(saved.agentSessionId && !resumeWithheld && { sessionId: saved.agentSessionId }),
        awaitingDestination: true,
      };
    } else if (saved.agentSessionId && allowSessionIdResume) {
      const resumeCmd = resolvedAgentBaseCommand
        ? buildResumeCommand(agentId, saved.agentSessionId, resumeFlags, baseCommand)
        : buildResumeCommand(agentId, saved.agentSessionId, resumeFlags);
      if (resumeCmd) {
        command = resumeCmd;
        resumed = true;
        // The conversation this pane is reattaching to. Carried onto the
        // respawn so it's on the terminal record from the moment the PTY
        // exists, rather than only if a later teardown manages to observe it.
        respawnSessionId = saved.agentSessionId;
        resumedSessionId = saved.agentSessionId;
      } else if (hasPersistedFlags) {
        command = buildFromPersistedFlags();
        // Had the id and permission to resume it, but the agent couldn't turn
        // that into a command — a config/build issue, not a collision.
        sessionLostOnRestore = "no-resume-command";
      } else if (agentSettings) {
        command = appendCallerLaunchFlagsToCommand(
          generateAgentCommand(baseCommand, effectiveEntry, agentId, {
            clipboardDirectory,
            modelId: saved.agentModelId,
            systemPromptArgs: staleSystemPromptArgs,
            presetArgs: preset?.args,
            globalSkipPermissions,
            sessionId: mintFreshSessionId(),
          }),
          callerLaunchFlags
        );
        sessionLostOnRestore = "no-resume-command";
      }
    } else {
      // Either no session id was captured (graceful-shutdown pattern match missed
      // or timed out) or a sibling owns the one this snapshot carries. Try the
      // agent's resume-latest fallback before falling through to a fresh launch so
      // the user keeps their prior conversation. Suppressed when a sibling pane
      // owns this agent+cwd's single slot, or holds a session in that directory:
      // resume-latest resolves to the most recent session in scope, so several
      // panes running it would all land in the SAME conversation (#11461).
      // `resumeWithheld` gates it too, so the two allowances can't be set
      // inconsistently by a caller: a pane denied the session id it carries must
      // not reach that same conversation through the back door, since the owner
      // replaying it is exactly what resume-latest would resolve to.
      let resumeLatestCmd: string | undefined;
      // The id the fallback would have resolved to, when the caller looked it up
      // (#12178). Naming it turns an anonymous "whatever is most recent" launch
      // into the same conversation on the record, so this pane stops being an
      // unknown live writer. Falls through to the bare fallback if the agent
      // can't build an exact resume, which leaves today's behaviour intact.
      const namedResumeLatestId = options?.resolvedResumeLatestSessionId;
      if (allowResumeLatest && !resumeWithheld) {
        if (namedResumeLatestId) {
          const namedCmd = resolvedAgentBaseCommand
            ? buildResumeCommand(agentId, namedResumeLatestId, resumeFlags, baseCommand)
            : buildResumeCommand(agentId, namedResumeLatestId, resumeFlags);
          if (namedCmd) {
            resumeLatestCmd = namedCmd;
            respawnSessionId = namedResumeLatestId;
            resumedSessionId = namedResumeLatestId;
          }
        }
        if (coldLaunch?.conversationCwd === undefined) {
          resumeLatestCmd ??= resolvedAgentBaseCommand
            ? buildResumeLatestCommand(agentId, resumeFlags, baseCommand)
            : buildResumeLatestCommand(agentId, resumeFlags);
        }
      }
      if (coldLaunch && !resumeLatestCmd) {
        const heldReason: RestoreRecoveryReason | undefined = resumeWithheld
          ? "sibling-owns-session-id"
          : !allowResumeLatest && buildResumeLatestCommand(agentId) !== undefined
            ? "sibling-owns-resume-latest-slot"
            : coldLaunch.conversationCwd !== undefined
              ? "session-unresolved"
              : undefined;
        if (heldReason) restoreRecovery = { reason: heldReason };
      }
      // Why resume-latest didn't run, or didn't help — lazy and memoized so the
      // capability probe below runs at most once, and never at all when
      // `resumeLatestCmd` already succeeded. Reused across whichever
      // fresh-launch path ends up building `command`, since that choice is
      // orthogonal to what suppressed (or never offered) the resume this pane
      // would otherwise have used (#12182).
      let elseReasonCache: SessionLostReason | undefined;
      const getElseReason = (): SessionLostReason =>
        (elseReasonCache ??= resumeWithheld
          ? "sibling-owns-session-id"
          : // Config-only, so flag-independent and in agreement with the
            // restore election's own probe — keeps resume-latest suppression
            // from being mislabeled a slot collision for an agent that has no
            // such fallback to collide over.
            !allowResumeLatest && buildResumeLatestCommand(agentId) !== undefined
            ? "sibling-owns-resume-latest-slot"
            : "no-resume-path");
      if (resumeLatestCmd) {
        command = resumeLatestCmd;
        resumed = true;
      } else if (hasPersistedFlags) {
        command = buildFromPersistedFlags();
        sessionLostOnRestore = getElseReason();
      } else if (agentSettings) {
        command = appendCallerLaunchFlagsToCommand(
          generateAgentCommand(baseCommand, effectiveEntry, agentId, {
            clipboardDirectory,
            modelId: saved.agentModelId,
            systemPromptArgs: staleSystemPromptArgs,
            presetArgs: preset?.args,
            globalSkipPermissions,
            sessionId: mintFreshSessionId(),
          }),
          callerLaunchFlags
        );
        sessionLostOnRestore = getElseReason();
      } else if (getElseReason() !== "no-resume-path") {
        // Nothing above rebuilt the command, so `command` still holds
        // `saved.command` — which is itself a persisted resume command whenever an
        // earlier restore built one. Inheriting it would reinstate the very
        // collision this suppression exists to prevent, so launch clean.
        command = buildLaunchCommandFromFlags(baseCommand, agentId, injectedFromEmpty, {
          clipboardDirectory,
          shareClipboardDirectory,
        });
        sessionLostOnRestore = getElseReason();
      }
    }

    // Last, so every hold restore itself decided keeps its own reason. A pane
    // with nothing exact to resume is held too: "never" has to mean nothing
    // starts, not only that no conversation is reopened. A hold (#14017,
    // #18178) names this pane, so it outranks the setting, and holds under
    // "always" as well. Only a pane a plugin launched says a plugin held it.
    const policyHold: RestoreRecoveryReason | undefined =
      saved.holdOnRestart === true
        ? readLaunchedByPluginId(saved) !== undefined
          ? "held-by-plugin"
          : "held-on-restart"
        : (options?.resumeOnRestart ?? "always") !== "always"
          ? "resume-deferred"
          : undefined;
    if (!restoreRecovery && policyHold !== undefined) {
      restoreRecovery = {
        reason: policyHold,
        ...(resumedSessionId !== undefined && { sessionId: resumedSessionId }),
      };
    }

    // A fresh start from captured flags gets its id here (#18552), on the launch
    // alone: the captured flags themselves never hold one.
    if (!restoreRecovery && !resumed && sessionLostOnRestore && command && !respawnSessionId) {
      const fresh = assignFreshSession(command, agentId, baseCommand);
      command = fresh.command;
      respawnSessionId = fresh.sessionId;
    }

    if (restoreRecovery) {
      command = buildHeldCommand();
      respawnSessionId = undefined;
      sessionLostOnRestore = undefined;
    }
  }

  const respawnKind = normalizePtyKind(kind);
  const isDevPreview = kind === "dev-preview";
  const location = (saved.location === "dock" ? "dock" : "grid") as "grid" | "dock";
  // A plain terminal whose process had exited on its own comes back showing
  // that exit, not running again (#15941). An agent pane keeps its resume path.
  const restoredExitCode =
    respawnKind === "terminal" && !isAgentPanel ? sanitizeSavedExitCode(saved.exitCode) : undefined;

  const lastSeen = isAgentPanel ? sanitizeAgentObservation(saved.lastAgentObservation) : undefined;
  // What the restore reports as seen is what was seen when the process last
  // stopped, as the continue offer judges it: a pane no view ever showed has
  // no host report, only that stop (#18314).
  const seenAtStop = isAgentPanel ? readStopObservation(saved) : undefined;
  // Nothing is rebuilt for a pane restored exited, so it records no disposition.
  const restoreProvenance: TerminalRestoreProvenance | undefined =
    respawnKind === "terminal" && restoredExitCode === undefined
      ? {
          at: options?.restoredAt ?? Date.now(),
          disposition: restoreRecovery ? "held" : resumed ? "resume" : "fresh",
          ...(seenAtStop !== undefined && { lastSeen: seenAtStop }),
        }
      : undefined;

  // Stale-preset split-brain: when saved.agentPresetId was set but the preset
  // no longer resolves (deleted custom preset, CCR route removed from config),
  // clear agentPresetId/agentPresetColor and strip the preset suffix from the
  // title so the respawned panel doesn't lie about its preset identity. Note the
  // captured launch env (`env` below) is still replayed independently (#10922) —
  // a deleted preset shouldn't silently swap a live session's provider — so the
  // command/env are not necessarily "default" here, only the preset badge is.
  presetWasStale = isAgentPanel && presetWasStale;
  const respawnAgentPresetId = presetWasStale ? undefined : savedPresetIdForRespawn;
  const respawnAgentPresetColor = presetWasStale
    ? undefined
    : (preset?.color ?? savedPresetColorForRespawn);
  const respawnOriginalPresetId = presetWasStale
    ? undefined
    : (saved.originalPresetId ?? savedPresetIdForRespawn);
  // A user-locked title never contains preset branding — stripping it on a
  // stale preset would destroy a human rename, so the lock exempts it.
  const userLockedTitle = saved.titleMode === "user";
  const respawnTitle =
    presetWasStale && !userLockedTitle
      ? (agentId ? getAgentConfig(agentId)?.name : saved.title) || saved.title
      : saved.title;

  return {
    kind: respawnKind,
    launchAgentId: agentId,
    title: respawnTitle,
    // A stale preset's pinned title was just stripped — drop the pin with it
    // (unless the user locked the title, which the strip above exempts).
    titleMode: presetWasStale && !userLockedTitle ? undefined : saved.titleMode,
    ...(saved.displayEmoji && { displayEmoji: saved.displayEmoji }),
    cwd: coldLaunch?.cwd || saved.cwd || projectRoot || "",
    worktreeId: coldLaunch?.worktreeId ?? saved.worktreeId,
    location,
    requestedId: mintFreshTerminalId ? undefined : saved.id,
    // A saved id we can't reuse means the original may still be running its
    // command, so a plain terminal comes back as a bare shell — never a second
    // `npm run dev` (#13172). The command stays with the original PTY rather
    // than this pane: carried here it would persist, and any later spawn of
    // this pane (a reload after its shell exits, a rollback) would run it
    // while the original is still alive.
    command: isAgentPanel
      ? command
      : mintFreshTerminalId
        ? undefined
        : saved.command?.trim() || undefined,
    isInputLocked: saved.isInputLocked,
    devCommand: isDevPreview ? command : undefined,
    browserUrl: isDevPreview ? saved.browserUrl : undefined,
    browserHistory: isDevPreview ? saved.browserHistory : undefined,
    browserZoom: isDevPreview ? saved.browserZoom : undefined,
    devPreviewConsoleOpen: isDevPreview ? saved.devPreviewConsoleOpen : undefined,
    exitBehavior: isAgentPanel ? undefined : saved.exitBehavior,
    agentLaunchFlags: presetWasStale
      ? reconciledLaunchFlags
      : (reconciledLaunchFlags ?? saved.agentLaunchFlags),
    callerLaunchFlags: isAgentPanel && callerLaunchFlags.length > 0 ? callerLaunchFlags : undefined,
    agentModelId: saved.agentModelId,
    ...readSpawnProvenance(saved.spawnedBy, saved.scheduledRun),
    agentSessionId: respawnSessionId,
    agentPresetId: respawnAgentPresetId,
    agentPresetColor: respawnAgentPresetColor,
    originalPresetId: respawnOriginalPresetId,
    // Outlives a stale preset: the host refuses the launch rather than run it
    // on the plain CLI's backend (#18595).
    agentLauncherPresetId: isAgentPanel
      ? (saved.agentLauncherPresetId ?? presetLauncherId(preset))
      : undefined,
    isUsingFallback: presetWasStale ? undefined : saved.isUsingFallback,
    fallbackChainIndex: presetWasStale ? undefined : saved.fallbackChainIndex,
    sessionLostOnRestore,
    conversationCwd: coldLaunch
      ? coldLaunch.conversationCwd
      : sanitizeConversationCwd(saved.conversationCwd),
    // Spawned only for the conversation it holds, which is the one resumed
    // here or the one a held pane offers (#17087).
    conversationStore: readConversationStore(saved.conversationStore),
    restoreRecovery,
    restoreProvenance,
    ...(restoredExitCode !== undefined && { restoredExitCode }),
    // Carried as the pane's own until its new process reports something, so a
    // pane held again, or resumed and closed before reporting, keeps it (#14017).
    lastAgentObservation: lastSeen,
    // A held pane has run nothing since its stop, so the next restore still
    // judges it by that stop (#17886). A launched one is stopped again by
    // whatever ends it, and Main records that stop itself.
    ...(restoreRecovery &&
      isAgentPanel && {
        stopObservation: sanitizeAgentObservation(saved.stopObservation),
      }),
    ...pluginHoldArgs(saved),
    // Prefer the launch env captured in the snapshot (#10922) so the restored
    // session replays the same provider environment (e.g. a Z.AI/GLM preset or a
    // recipe's inline env) even when that preset/recipe no longer resolves in the
    // current store. Falls back to live re-resolution for legacy snapshots saved
    // before env was persisted, or when the saved env sanitizes to nothing safe.
    env: respawnEnv(agentId, saved, presetEnv),
    // The folder is in the saved env, so the account comes back only with it.
    agentAccountId: readAccountId(saved),
    settingsRecipe: savedSettingsRecipe(saved),
    extensionState: saved.extensionState,
    extensionStateVersion: restoredExtensionStateVersion(saved),
    pluginId: saved.pluginId,
    restore: true,
    lastActiveAt: sanitizeLastActiveAt(saved.lastActiveAt),
    scratchpad: sanitizeScratchpad(saved.scratchpad),
    firstPrompt: restoredFirstPrompt(saved, command, Boolean(restoreRecovery) || resumed),
  };
}

export function buildArgsForNonPtyRecreation(
  saved: SavedTerminalData,
  kind: PanelKind,
  projectRoot: string,
  activeWorktreeId?: string | null
): AddTerminalArgs {
  // A parked non-PTY panel is not re-parked (nothing is left running), so it
  // returns to where it was parked from and takes the dock rescue below.
  const savedLocation = (
    saved.location === "dock" ||
    (saved.location === "background" && saved.backgroundRestoreLocation === "dock")
      ? "dock"
      : "grid"
  ) as "grid" | "dock";
  // Rescue a persisted dock panel whose kind can't dock (or isn't registered yet
  // during this hydration) HERE, where the saved active worktree is known —
  // `addPanel`'s own dock→grid rescue runs too late to adopt a worktree (worktree
  // selection hydrates AFTER panel restore), so a worktree-less rescued panel
  // would strand in the global-only grid bucket, invisible once a worktree is
  // active (#11375 point 3). A worktree-less panel adopts the active worktree so
  // it returns VISIBLY to the grid; a dockable kind keeps its dock placement.
  //
  // A kind that isn't registered YET is not a kind that's gone (#13907): the
  // plugin host starts after panel restore, so a plugin panel's kind is absent
  // on every cold start. The rescue is only a stopgap there — the dock request
  // (and the worktree it was docked with, which the rescue overwrites) is
  // carried as `pendingDockWorktreeId` until the kind registers. A pending
  // request already saved from an earlier boot is kept the same way, and
  // honored outright if the kind has registered by now.
  const pluginOwned = saved.pluginId !== undefined || kind.includes(".");
  const kindRegistered = getPanelKindConfig(kind) !== undefined;
  const kindPending = !kindRegistered && pluginOwned;
  const savedPending = saved.pendingDockWorktreeId;
  const honorPending = savedPending !== undefined && panelKindIsDockable(kind);
  const requestedDock = savedLocation === "dock" || honorPending;
  const rescueDockToGrid = requestedDock && !panelKindIsDockable(kind);
  const location = rescueDockToGrid ? "grid" : requestedDock ? "dock" : "grid";
  const pendingDockWorktreeId =
    kindPending && !honorPending && (savedLocation === "dock" || savedPending !== undefined)
      ? savedLocation === "dock"
        ? (saved.worktreeId ?? null)
        : (savedPending ?? null)
      : undefined;
  const worktreeId = honorPending
    ? (savedPending ?? undefined)
    : rescueDockToGrid && saved.worktreeId == null && activeWorktreeId != null
      ? activeWorktreeId
      : saved.worktreeId;
  const base: AddTerminalArgs = {
    kind,
    title: saved.title,
    titleMode: saved.titleMode,
    ...(saved.displayEmoji && { displayEmoji: saved.displayEmoji }),
    cwd: resolveSavedCwd(saved.cwd, projectRoot),
    worktreeId,
    location,
    ...(pendingDockWorktreeId !== undefined && { pendingDockWorktreeId }),
    requestedId: saved.id,
    exitBehavior: saved.exitBehavior,
    agentPresetId: readPresetId(saved),
    agentPresetColor: readPresetColor(saved),
    originalPresetId: saved.originalPresetId ?? readPresetId(saved),
    isUsingFallback: saved.isUsingFallback,
    fallbackChainIndex: saved.fallbackChainIndex,
    extensionState: saved.extensionState,
    extensionStateVersion: restoredExtensionStateVersion(saved),
    pluginId: saved.pluginId,
    lastActiveAt: sanitizeLastActiveAt(saved.lastActiveAt),
  };

  const deserializer = getDeserializer(kind);
  if (deserializer) {
    return { ...base, ...deserializer(saved) };
  }

  return base;
}

// Moved to a standalone module so renderer-pure consumers (resume grouping,
// resume launch) can use it without pulling in the hydration import graph.
// Re-exported here for the existing hydration-side callers.
export { inferWorktreeIdFromCwd } from "../worktreePaths";

export function buildArgsForOrphanedTerminal(
  terminal: BackendTerminalData,
  projectRoot: string
): AddTerminalArgs {
  const cwd = terminal.cwd || projectRoot || "";
  let launchAgentId = resolveAgentId(terminal.launchAgentId);
  launchAgentId = inferAgentIdFromTitle(
    terminal.title,
    terminal.kind,
    launchAgentId,
    terminal.id,
    "Orphaned"
  );

  return {
    kind: normalizePtyKind(terminal.kind),
    launchAgentId,
    title: terminal.title,
    ...(terminal.lastObservedTitle && { lastObservedTitle: terminal.lastObservedTitle }),
    cwd,
    location: "grid",
    existingId: terminal.id,
    agentState: coerceAgentState(terminal.agentState),
    waitingReason: restoredWaitingReason(terminal),
    approvalKind: restoredApprovalKind(terminal),
    lastStateChange: terminal.lastStateChange,
    agentSessionId: terminal.agentSessionId,
    agentLaunchFlags: terminal.agentLaunchFlags,
    agentModelId: terminal.agentModelId,
    everDetectedAgent: terminal.everDetectedAgent,
    agentIncarnation: terminal.agentIncarnation,
    updateInstalled: terminal.updateInstalled,
    detectedAgentId: terminal.detectedAgentId,
    detectedProcessId: terminal.detectedProcessId,
    agentPresetId: terminal.agentPresetId,
    agentPresetColor: terminal.agentPresetColor,
    originalPresetId: terminal.originalAgentPresetId ?? terminal.agentPresetId,
    agentLauncherPresetId: terminal.agentLauncherPresetId,
    // No snapshot holds its launch env, so the host's word is all that keeps a
    // restart, and the sessions it captures, on this account (#18598).
    ...liveProcessAccount(launchAgentId, terminal),
  };
}
