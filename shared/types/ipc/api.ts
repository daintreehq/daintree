import type { PushProgressEvent } from "./gitPush.js";
import type { IdArrayFieldEdit } from "../../utils/layoutMerge.js";
import type { GitStatus, RepoOperationPin, StagingStatus } from "../git.js";
import type { AgentId } from "../agent.js";
import type { TabGroup, PanelTitleMode } from "../panel.js";
import type { TerminalInputWriter } from "../terminalInputWriter.js";
import type { WorktreeState } from "../worktree.js";
import type { TerminalSubmissionLookup } from "../terminalSubmission.js";
import type { TerminalOutputActivityLookup } from "../terminalStatus.js";
import type {
  Project,
  ProjectAddOptions,
  ProjectSettings,
  RecipeNameCollision,
  RunCommand,
  TerminalRecipe,
  TerminalSnapshot,
} from "../project.js";
import type { ChecklistState, HelpAssistantTier, IpcEventBusMap, IpcInvokeMap } from "./maps.js";
import type { GeneratedElectronAPI } from "./generated-api.js";
import type { AgentSettings, AgentSettingsEntry, ResumeOnRestart } from "../agentSettings.js";
import type { AgentPreset } from "../../config/agentRegistry.js";
import type { VoiceReasoningEffort } from "../../config/voiceCorrection.js";
import type { InferenceApiFamily } from "../../config/inferenceEndpoints.js";
import type {
  VoiceInputError,
  VoiceInputStatus,
  VoiceLiveSessionUpdate,
  VoiceLiveLevel,
  LocalSpeechModelStatus,
  VoicePauseRequest,
  VoiceRevealRequest,
  VoiceSessionEndReason,
  VoiceStopRequest,
} from "../voice.js";
import type {
  VoiceCorrectionTiming,
  VoiceCorrectionVerdict,
  VoicePrefetchMatch,
  VoiceSessionReport,
} from "../voiceSessionSummary.js";
export type { VoiceInputError, VoiceInputStatus };
import type {
  AuthValidation,
  ForgeProviderEntry,
  ForgePullRequestTerm,
  ResolvedForgeProvider,
  PushErrorClassification,
  Issue,
  PR,
  PRLookupResult,
  ForgeReferenceLookupResult,
  Page,
  ListOptions,
  ForgeUser,
  ForgeLabel,
  IssueComment,
  CreateIssueInput,
  EditIssueInput,
  IssueCloseReason,
  MergePRResult,
  PRDraftStateResult,
  PullRequestReview,
  RequestReviewersResult,
  ReviewThread,
  ForgeTokenHealthState,
  RateLimitDetails,
} from "../forge.js";
import type { ResourceProfilePayload } from "../resourceProfile.js";
import type {
  CreateWorktreeOptions,
  BranchInfo,
  WorktreeConfig,
  AttachIssuePayload,
  IssueAssociation,
} from "./worktree.js";
import type {
  WorktreePortAction,
  WorktreePortRequestArgs,
  WorktreePortResult,
} from "../worktree-port.js";
import type {
  TerminalSpawnOptions,
  TerminalReconnectResult,
  BackendTerminalInfo,
  TerminalInfoPayload,
  TerminalLocation,
  TerminalActivityPayload,
  SemanticSearchResult,
} from "./terminal.js";
import type { AppVersionInfo } from "./app.js";
import type {
  SerializeReadOptions,
  SerializedTerminalSnapshot,
  TerminalExitContext,
  TerminalKillOptions,
} from "../terminal.js";
import type {
  SaveArtifactOptions,
  SaveArtifactResult,
  ApplyPatchOptions,
  ApplyPatchResult,
  AgentStateChangePayload,
  AgentDetectedPayload,
  AgentExitedPayload,
  AgentFallbackTriggeredPayload,
  ArtifactDetectedPayload,
  AgentHelpRequest,
  AgentHelpResult,
} from "./agent.js";
import type {
  AgentSessionBookmarkMetadata,
  AgentSessionRecord,
  AgentSessionRetentionDays,
} from "./agentSessionHistory.js";
import type {
  DemoScreenshotResult,
  DemoStartCapturePayload,
  DemoStartCaptureResult,
  DemoStopCaptureResult,
  DemoCaptureStatus,
  DemoAnnotateResult,
  DemoAnnotationPlacement,
  DemoAnnotationSize,
  DemoTerminalKey,
} from "./demo.js";
import type {
  CopyTreeResult,
  CopyTreeOptions,
  CopyTreeTestConfigOptions,
  FileTreeNode,
  CopyTreeProgress,
  CopyTreeStopReason,
} from "./copyTree.js";
import type { CopyTreeRunSource } from "./copyTreeHistory.js";
import type {
  SystemWakePayload,
  SystemOpenInEditorPayload,
  SystemOpenInEditorFallback,
  CliAvailability,
  CliAvailabilitySnapshot,
  AgentCliDetails,
  AgentVersionInfo,
  AgentUpdateSettings,
  SystemHealthCheckResult,
  PrerequisiteSpec,
  PrerequisiteCheckResult,
} from "./system.js";
import type { AppState, BootResult, HydrateResult } from "./app.js";
import type { LogEntry, LogFilterOptions } from "./logs.js";
import type { RetryAction, ErrorRecord, RetryProgressPayload } from "./errors.js";
import type { EventRecord } from "./events.js";
import type {
  ProjectCloseResult,
  ProjectSleepOptions,
  ProjectSleepResult,
  ProjectStats,
  ProjectStatusMap,
  BulkProjectStats,
  ProjectSwitchOutgoingState,
  ProjectSwitchResult,
} from "./project.js";
import type { GitInitOptions, GitInitProgressEvent, GitInitResult } from "./gitInit.js";
import type { CloneRepoOptions, CloneRepoResult, CloneRepoProgressEvent } from "./gitClone.js";
import type {
  PRDetectedPayload,
  PRClearedPayload,
  IssueDetectedPayload,
  IssueNotFoundPayload,
  ForgeRepositoryStats,
  ForgeRepoStatsAndPagePayload,
  ForgeRepoCountsUpdatedPayload,
  ForgeFirstPageCachePayload,
  ForgeProjectHealthPayload,
  IssueLinkTarget,
  ForgeNewPRLink,
  ForgeNewPRLinkRequest,
} from "./forge.js";
import type { TerminalConfig } from "./config.js";
import type { KeepAwakeState } from "./keepAwake.js";
import type { IdleTerminalNotifyPayload } from "./idleTerminals.js";
import type { IdleBackgroundClosedPayload } from "./idleBackgroundAutoClose.js";
import type { KeyAction } from "../keymap.js";

/**
 * This machine's saved keybinding overrides, numbered by save. A read, a
 * write's reply and the pushes reach a view separately, so it keeps the
 * newest (#15579).
 */
export interface KeybindingOverridesSnapshot {
  revision: number;
  overrides: Record<string, string[]>;
}

export interface KeybindingImportResult {
  ok: boolean;
  overrides: Record<string, string[]>;
  applied: number;
  skipped: number;
  errors: string[];
}
import type {
  TerminalStatusPayload,
  TerminalSubmitStatusPayload,
  TerminalFirstPromptPayload,
  TerminalObservedTitlePayload,
  PtyHostActivityTier,
  SpawnResult,
  TerminalResourceBatchPayload,
  BroadcastWriteResultPayload,
  HostMemoryPauseSnapshot,
  TerminalReliabilityMetricPayload,
  TerminalResizeResult,
} from "../pty-host.js";
import type {
  FileSearchPayload,
  FileSearchResult,
  FileReadPayload,
  FileReadResult,
} from "./files.js";
import type { DevPreviewStateChangedPayload, DevPreviewAllSessionsPayload } from "./devPreview.js";
import type { AppAgentConfig } from "../appAgent.js";
import type { ActionContext } from "../actions.js";
import type { AppThemeConfig } from "../appTheme.js";
import type { SanitizedTelemetryEvent, TelemetryPreviewState } from "./telemetryPreview.js";

export interface NotificationSettings {
  enabled: boolean;
  completedEnabled: boolean;
  waitingEnabled: boolean;
  soundEnabled: boolean;
  completedSoundFile: string;
  waitingSoundFile: string;
  escalationSoundFile: string;
  waitingEscalationEnabled: boolean;
  waitingEscalationDelayMs: number;
  workingPulseEnabled: boolean;
  workingPulseSoundFile: string;
  uiFeedbackSoundEnabled: boolean;
  /**
   * This device's level for every sound Play sound covers, as linear gain 0-1.
   * Absent means full volume, as before the setting existed.
   */
  soundVolume?: number;
  /**
   * High memory use notices, for this machine and every host it shows. Off
   * silences the inbox rows and the launch bar, never the sidebar row or an
   * episode's one critical toast. Absent means on (#18584).
   */
  systemMemoryEnabled?: boolean;
  /** When true, the project window flashes once no agent is still working (the "all-clear"). */
  flashEnabled: boolean;
  /** When true, non-urgent notifications are suppressed during the scheduled window. */
  quietHoursEnabled: boolean;
  /** Start of the quiet window, minutes since local midnight (0-1439). */
  quietHoursStartMin: number;
  /** End of the quiet window, minutes since local midnight (0-1439). Start === End disables. */
  quietHoursEndMin: number;
  /** Days the schedule applies to, 0 (Sun) - 6 (Sat). Empty array means every day. */
  quietHoursWeekdays: number[];
  /** When true, the bell drawer groups entries by worktree/project context. */
  groupByContext?: boolean;
}

// ElectronAPI Type (exposed via preload)

/**
 * Complete Electron API exposed to renderer.
 *
 * Namespaces backed by `defineIpcNamespace` + a `*.preload.ts` shim are
 * generated into `GeneratedElectronAPI` by `scripts/codegen/ipc-renderer.mjs`.
 * Hand-maintained entries below either layer event listeners and other non-
 * invoke methods on top of a generated namespace (intersected with
 * `GeneratedElectronAPI[<ns>]`) or cover namespaces that are not generated
 * (legacy `ipcMain.handle` registrations, variadic plugin invocations, the
 * positional-arg `demo` namespace, etc.).
 */
export interface ElectronAPI extends GeneratedElectronAPI {
  // Remote Hosts namespaces with a push channel.
  remoteHosts: GeneratedElectronAPI["remoteHosts"] & {
    onEvent(callback: (event: import("./remoteHosts.js").RemoteHostsEvent) => void): () => void;
    onSshSignInEvent(
      callback: (event: import("./remoteHosts.js").SshSignInEvent) => void
    ): () => void;
  };
  hostMode: GeneratedElectronAPI["hostMode"] & {
    onEvent(callback: (event: import("./hostMode.js").HostModeEvent) => void): () => void;
  };
  deviceAnswer: GeneratedElectronAPI["deviceAnswer"] & {
    onEvent(callback: (event: import("./deviceAnswer.js").DeviceAnswerEvent) => void): () => void;
  };
  driveLease: GeneratedElectronAPI["driveLease"] & {
    onEvent(callback: (event: import("./driveLease.js").DriveLeaseEvent) => void): () => void;
  };
  operations: GeneratedElectronAPI["operations"] & {
    onEvent(callback: (event: import("./operations.js").OperationsEvent) => void): () => void;
  };
  fileTransfer: GeneratedElectronAPI["fileTransfer"] & {
    onEvent(callback: (event: import("./fileTransfer.js").FileTransferEvent) => void): () => void;
  };
  hostMetrics: GeneratedElectronAPI["hostMetrics"] & {
    onEvent(callback: (event: import("./hostMetrics.js").HostMetricsEvent) => void): () => void;
  };
  canopyHost: GeneratedElectronAPI["canopyHost"] & {
    onEvent(callback: (event: import("./canopyHost.js").CanopyHostEvent) => void): () => void;
  };
  canopyWindow: GeneratedElectronAPI["canopyWindow"] & {
    /** A Trash review the global Assistant handed over is waiting (#18494): take it. */
    onTrashReviewOffered(callback: () => void): () => void;
  };
  portForwards: GeneratedElectronAPI["portForwards"] & {
    onEvent(callback: (event: import("./portForwards.js").PortForwardsEvent) => void): () => void;
  };
  // Invoke methods are generated; onWebglThresholds is the hand-wired push
  // listener for the webglBudget apply step (surface-view side).
  paintSurface: GeneratedElectronAPI["paintSurface"] & {
    onWebglThresholds(
      callback: (payload: import("../paintFabricSurface.js").SurfaceWebglThresholds) => void
    ): () => void;
  };
  worktree: {
    getAll(): Promise<WorktreeState[]>;
    /**
     * `getAll` plus the workspace host's own git-backed verdict, so a caller
     * can tell an empty list that means "no repository here" from one that
     * means "the host has not reported yet" (#11650).
     */
    getAllWithStatus(): Promise<import("../worktree.js").WorktreeListResult>;
    refresh(worktreeId?: string): Promise<void>;
    refreshPullRequests(): Promise<void>;
    getPRStatus(): Promise<import("../workspace-host.js").PRServiceStatus | null>;
    setActive(worktreeId: string): Promise<void>;
    /**
     * Create a worktree, reporting the branch the host actually landed on and
     * its initial setup state alongside the id.
     *
     * The branch is not always the one requested: the host resolves collisions
     * atomically against the failing `git worktree add`, so it can suffix the
     * name or switch to reusing an existing local branch. Both extra fields
     * travel with the result because worktree rows reach the renderer over a
     * different port, so reading them back afterwards races this response.
     */
    create(
      options: CreateWorktreeOptions,
      rootPath: string,
      /** Names the create as a host operation; only a remote view passes one. */
      opId?: string
    ): Promise<import("../worktree.js").WorktreeCreateResult>;
    listBranches(rootPath: string): Promise<BranchInfo[]>;
    fetchPRBranch(rootPath: string, prNumber: number, headRefName: string): Promise<void>;
    getRecentBranches(rootPath: string): Promise<string[]>;
    getDefaultPath(rootPath: string, branchName: string): Promise<string>;
    getAvailableBranch(rootPath: string, branchName: string): Promise<string>;
    delete(worktreeId: string, force?: boolean, deleteBranch?: boolean): Promise<void>;
    attachIssue(payload: AttachIssuePayload): Promise<void>;
    detachIssue(worktreeId: string): Promise<void>;
    getAllIssueAssociations(): Promise<Record<string, IssueAssociation>>;
    restartService(): Promise<void>;
    retryProjectLoad(): Promise<void>;
    retryAuthFetch(): Promise<void>;
    onRemove(callback: (data: { worktreeId: string }) => void): () => void;
    onActivated(callback: (data: { worktreeId: string }) => void): () => void;
  };
  worktreePort: {
    request<K extends WorktreePortAction>(
      action: K,
      ...args: WorktreePortRequestArgs<K>
    ): Promise<WorktreePortResult<K>>;
    onEvent(type: string, callback: (data: unknown) => void): () => void;
    isReady(): boolean;
    onReady(callback: () => void): () => void;
    onDisconnected(callback: () => void): () => void;
    onFatalDisconnect(callback: () => void): () => void;
  };
  terminal: {
    spawn(options: TerminalSpawnOptions): Promise<string>;
    /** `writer` names who sent it (#18528); without one nobody is named, never a person. */
    write(id: string, data: string, writer?: TerminalInputWriter): void;
    /**
     * Submit text as one submission. `submissionToken` is the caller's own
     * correlator (#12337): pass it here and read the outcome back through
     * `getSubmissions` or `terminal.getStatus`. Untokened submits are not
     * tracked and retain nothing. `handbackCode` is the code minted for a
     * submission that asked for a handback (#12488), whose instruction is
     * already in `text`. `imagePaths` are the composer's image chips, in
     * order, each also present in `text` (#12792). `guard: "no-choice-dialog"`
     * refuses the submission with `TERMINAL_CHOICE_DIALOG` while the agent is
     * observed waiting on a choice dialog, and again when it reaches the lane
     * (#16209).
     */
    submit(
      id: string,
      text: string,
      submissionToken?: string,
      handbackCode?: string,
      imagePaths?: string[],
      guard?: "no-choice-dialog",
      writer?: TerminalInputWriter
    ): Promise<void>;
    /**
     * Resolve one submission token across several terminals (#12337). Answers
     * `found` / `absent` / `unreadable` per id — a terminal that could not be
     * read is never reported as holding no record.
     */
    getSubmissions(
      terminalIds: string[],
      submissionToken: string
    ): Promise<Record<string, TerminalSubmissionLookup>>;
    /**
     * Read `lastOutputChangeAt` across several terminals (#12495). Answers
     * `read` / `unreadable` per id — a terminal that could not be read is never
     * reported as one whose screen has not changed.
     */
    getOutputActivity(terminalIds: string[]): Promise<Record<string, TerminalOutputActivityLookup>>;
    resize(id: string, cols: number, rows: number): void;
    kill(id: string, options?: TerminalKillOptions): Promise<void>;
    gracefulKill(id: string, options?: TerminalKillOptions): Promise<string | null>;
    trash(id: string): Promise<void>;
    restore(id: string): Promise<boolean>;
    setActivityTier(id: string, tier: PtyHostActivityTier, pollingIntervalMs?: number): void;
    /** Report the UI-focused terminal (or null) so the pty-host can prioritize it under backpressure/batching. */
    setFocused(id: string | null): void;
    acknowledgeData(id: string, length: number): void;
    getForProject(projectId: string): Promise<BackendTerminalInfo[]>;
    getAvailableTerminals(): Promise<BackendTerminalInfo[]>;
    getTerminalsByState(state: import("../agent.js").AgentState): Promise<BackendTerminalInfo[]>;
    getAllTerminals(): Promise<BackendTerminalInfo[]>;
    searchSemanticBuffers(
      query: string,
      isRegex: boolean,
      terminalIds?: string[]
    ): Promise<SemanticSearchResult>;
    reconnect(terminalId: string): Promise<TerminalReconnectResult>;
    reconnectBulk(terminalIds: string[]): Promise<Record<string, TerminalReconnectResult>>;
    replayHistory(terminalId: string, maxLines?: number): Promise<{ replayed: number }>;
    getSerializedState(
      terminalId: string,
      options?: SerializeReadOptions
    ): Promise<SerializedTerminalSnapshot | null>;
    getSerializedStates(
      terminalIds: string[]
    ): Promise<Record<string, SerializedTerminalSnapshot | null>>;
    getSharedBuffers(): Promise<{
      visualBuffers: SharedArrayBuffer[];
      signalBuffer: SharedArrayBuffer | null;
    }>;
    getInfo(id: string): Promise<TerminalInfoPayload>;
    locate(id: string): Promise<TerminalLocation>;
    onData(
      id: string,
      callback: (data: string | Uint8Array, streamEnd?: number, grant?: "host") => void
    ): () => void;
    onExit(
      callback: (id: string, exitCode: number, context?: TerminalExitContext) => void
    ): () => void;
    onAgentStateChanged(callback: (data: AgentStateChangePayload) => void): () => void;
    onAgentDetected(callback: (data: AgentDetectedPayload) => void): () => void;
    onAgentExited(callback: (data: AgentExitedPayload) => void): () => void;
    onFallbackTriggered(callback: (data: AgentFallbackTriggeredPayload) => void): () => void;
    onAllAgentsClear(
      callback: (data: { timestamp: number; shouldFlash: boolean }) => void
    ): () => void;
    onActivity(callback: (data: TerminalActivityPayload) => void): () => void;
    onTrashed(callback: (data: { id: string; expiresAt: number }) => void): () => void;
    onRestored(callback: (data: { id: string }) => void): () => void;
    forceResume(id: string): Promise<void>;
    /**
     * Turn off the input modes a dead program left on (mouse tracking,
     * bracketed paste, cursor keys), in the pane and its host mirror, without
     * writing to the process (#17328). False when the terminal has no live
     * screen to reset.
     */
    resetModes(id: string): Promise<boolean>;
    /** Main's current terminal-host memory pause, ORed across every host shard (#12375). */
    getHostMemoryPause(): Promise<HostMemoryPauseSnapshot>;
    /**
     * Mint a dedicated worker-ingest MessagePort for this terminal (issue
     * #10960). Resolves with the handshake token; the port itself arrives via
     * a `terminal-worker-port` window message carrying the same token.
     */
    requestWorkerIngestPort(id: string): Promise<{ token: string } | null>;
    releaseWorkerIngestPort(id: string): Promise<void>;
    onStatus(callback: (data: TerminalStatusPayload) => void): () => void;
    /** Submit-lane status for one terminal (#11875). Fires only for submits that
     *  cross the slow/stalled threshold or fail. */
    onSubmitStatus(callback: (data: TerminalSubmitStatusPayload) => void): () => void;
    /** The first send written to an agent run of this project that had no first prompt (#15521). */
    onFirstPrompt(callback: (data: TerminalFirstPromptPayload) => void): () => void;
    /** An agent run of this project took a new title, as the host observed it (#18369). */
    onObservedTitle(callback: (data: TerminalObservedTitlePayload) => void): () => void;
    /** A pane's pending terminal notices changed. Callers filter by `terminalId`. */
    onNotifyState(
      callback: (data: import("../terminalNotify.js").PaneNotifyState) => void
    ): () => void;
    /** A pane's Decisions state changed (#16016). Callers filter by `terminalId`. */
    onDecisionState(
      callback: (data: import("../decisions.js").PaneDecisionState) => void
    ): () => void;
    onReliabilityMetric(callback: (data: TerminalReliabilityMetricPayload) => void): () => void;
    /**
     * Geometry the PTY actually holds after each resize it processed. Compare
     * against the live xterm grid to detect a split neither side can see alone.
     */
    onResizeResult(callback: (id: string, result: TerminalResizeResult) => void): () => void;
    onResourceMetrics(
      callback: (data: { metrics: TerminalResourceBatchPayload; timestamp: number }) => void
    ): () => void;
    onBackendCrashed(
      callback: (data: {
        crashType: string;
        code: number | null;
        signal: string | null;
        timestamp: number;
      }) => void
    ): () => void;
    onBackendRecovering(
      callback: (data: {
        crashType: string;
        code: number | null;
        signal: string | null;
        timestamp: number;
      }) => void
    ): () => void;
    onBackendReady(callback: () => void): () => void;
    sendKey(id: string, key: string, writer?: TerminalInputWriter): void;
    batchDoubleEscape(ids: string[], writer?: TerminalInputWriter): void;
    broadcastWrite(
      ids: string[],
      data: string,
      reportSuccess?: boolean,
      writer?: TerminalInputWriter
    ): void;
    onBroadcastWriteResult(callback: (data: BroadcastWriteResultPayload) => void): () => void;
    updateTitle(id: string, title: string, titleMode: PanelTitleMode): void;
    updateWorktreeId(id: string, worktreeId: string | null): void;
    onSpawnResult(callback: (id: string, result: SpawnResult) => void): () => void;
    onReduceScrollback(callback: (data: { targetLines: number }) => void): () => void;
    onRestoreScrollback(callback: (data: { terminalIds: string[] }) => void): () => void;
    restartService(): Promise<void>;
    onReclaimMemory(callback: () => void): () => void;
    /**
     * Terminal-host memory pause changes. Main pushes only to each window's
     * active view, so pair with `getHostMemoryPause`.
     */
    onHostMemoryPause(callback: (snapshot: HostMemoryPauseSnapshot) => void): () => void;
  };
  files: GeneratedElectronAPI["files"] & {
    search(payload: FileSearchPayload): Promise<FileSearchResult>;
    read(payload: FileReadPayload): Promise<FileReadResult>;
    /**
     * The native path of each dropped or pasted `File`, in order, via
     * `webUtils.getPathForFile` in the preload. The only path-recovery bridge
     * on `window.electron`; it narrows the surface but does not isolate it —
     * plugin views render in this same document and can reach it too. `""`
     * for a synthetic or non-disk File (treat it as unresolvable).
     */
    getDroppedFilePaths(files: readonly File[]): string[];
  };
  watchdog: {
    restart(): Promise<void>;
    onDisabled(
      callback: (data: {
        attemptCount: number;
        lastExitCode: number | null;
        timestamp: number;
      }) => void
    ): () => void;
    onActive(callback: () => void): () => void;
  };
  // slashCommands is generated — see GeneratedElectronAPI.
  artifact: {
    onDetected(callback: (data: ArtifactDetectedPayload) => void): () => void;
    saveToFile(options: SaveArtifactOptions): Promise<SaveArtifactResult | null>;
    applyPatch(options: ApplyPatchOptions): Promise<ApplyPatchResult>;
  };
  copyTree: {
    generate(
      worktreeId: string,
      options?: CopyTreeOptions,
      includeContent?: boolean,
      source?: CopyTreeRunSource,
      name?: string
    ): Promise<CopyTreeResult>;
    generateAndCopyFile(
      worktreeId: string | undefined,
      options?: CopyTreeOptions,
      source?: CopyTreeRunSource,
      name?: string
    ): Promise<CopyTreeResult>;
    injectToTerminal(
      terminalId: string,
      worktreeId: string,
      options?: CopyTreeOptions,
      injectionId?: string,
      source?: CopyTreeRunSource,
      name?: string
    ): Promise<CopyTreeResult>;
    isAvailable(): Promise<boolean>;
    cancel(injectionId?: string, reason?: CopyTreeStopReason): Promise<void>;
    getFileTree(
      worktreeId: string,
      dirPath?: string,
      includeExcluded?: boolean
    ): Promise<FileTreeNode[]>;
    testConfig(
      worktreeId: string,
      options?: CopyTreeTestConfigOptions
    ): Promise<import("./copyTree.js").CopyTreeTestConfigResult>;
    onProgress(callback: (progress: CopyTreeProgress) => void): () => void;
  };
  editor: {
    getConfig(projectId?: string): Promise<import("../editor.js").EditorGetConfigResult>;
    setConfig(payload: import("../editor.js").EditorSetConfigPayload): Promise<void>;
    setDefault(payload: import("../editor.js").EditorSetDefaultPayload): Promise<void>;
    clearProjectPreference(
      payload: import("../editor.js").EditorClearProjectPreferencePayload
    ): Promise<void>;
    discover(): Promise<import("../editor.js").DiscoveredEditor[]>;
  };
  // getResourceProfile comes from GeneratedElectronAPI; the rest are legacy
  // typedHandle registrations plus event listeners.
  system: GeneratedElectronAPI["system"] & {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    showItemInFolderUnconfined(path: string): Promise<void>;
    openInEditor(
      payload: SystemOpenInEditorPayload & { projectId?: string }
    ): Promise<SystemOpenInEditorFallback | void>;
    checkCommand(command: string): Promise<boolean>;
    checkDirectory(path: string): Promise<boolean>;
    getHomeDir(): Promise<string>;
    getTmpDir(): Promise<string>;
    getCliAvailability(): Promise<CliAvailability>;
    refreshCliAvailability(): Promise<CliAvailability>;
    getAgentCliDetails(): Promise<AgentCliDetails>;
    getAgentVersions(): Promise<AgentVersionInfo[]>;
    getAgentVersion(agentId: string, refresh?: boolean): Promise<AgentVersionInfo>;
    refreshAgentVersions(): Promise<AgentVersionInfo[]>;
    getAgentUpdateSettings(): Promise<AgentUpdateSettings>;
    setAgentUpdateSettings(settings: AgentUpdateSettings): Promise<void>;
    healthCheck(
      options?: import("./system.js").SystemHealthCheckOptions
    ): Promise<SystemHealthCheckResult>;
    getHealthCheckSpecs(agentIds?: string[]): Promise<PrerequisiteSpec[]>;
    checkTool(spec: PrerequisiteSpec): Promise<PrerequisiteCheckResult>;
    downloadDiagnostics(): Promise<boolean>;
    collectDiagnosticsForReview(): Promise<import("./system.js").DiagnosticsReviewPayload>;
    saveDiagnosticsBundle(
      payload: import("./system.js").DiagnosticsBundleSavePayload
    ): Promise<boolean>;
    getAppMetrics(): Promise<import("./system.js").AppMetricsSummary>;
    getHardwareInfo(): Promise<import("./system.js").HardwareInfo>;
    getProcessMetrics(): Promise<import("./system.js").ProcessMetricEntry[]>;
    getHeapStats(): Promise<import("./system.js").HeapStats>;
    getDiagnosticsInfo(): Promise<import("./system.js").DiagnosticsInfo>;
    getReportEnrichment(): Promise<import("./system.js").ReportIssueEnrichment>;
    startRendererCpuProfile(): Promise<import("./system.js").RendererCpuProfileStartResult>;
    stopRendererCpuProfile(): Promise<import("./system.js").RendererCpuProfileStopResult>;
    installAgent(
      payload: import("./system.js").AgentInstallPayload
    ): Promise<import("./system.js").AgentInstallResult>;
    onAgentInstallProgress(
      callback: (event: import("./system.js").AgentInstallProgressEvent) => void
    ): () => void;
    onWake(callback: (data: SystemWakePayload) => void): () => void;
    onResourceProfileChanged(callback: (payload: ResourceProfilePayload) => void): () => void;
  };
  app: {
    getState(): Promise<AppState>;
    setState(partialState: Partial<AppState>): Promise<void>;
    getVersion(): Promise<string>;
    getVersionInfo(): Promise<AppVersionInfo>;
    hydrate(): Promise<HydrateResult>;
    boot(): Promise<BootResult>;
    quit(): Promise<void>;
    forceQuit(): Promise<void>;
    resetAndRelaunch(): Promise<void>;
    /** Persist the permanent dismissal of the Rosetta translation warning banner. */
    dismissRosettaWarning(): Promise<void>;
    /**
     * Clear a single panel's quarantine entry from the suspect ledger so it
     * hydrates normally on the next launch. Returns `{ cleared: true }` if the
     * ledger had a record for the given panel ID, `false` otherwise (e.g.,
     * already cleared or never quarantined). Next-restart-only — does not
     * re-hydrate the panel in the current session.
     */
    clearQuarantinedPanel(panelId: string): Promise<{ cleared: boolean }>;
    /**
     * Restart into safe mode after a native confirm, from the startup stuck
     * card. `started: false` when the user cancelled or another quit or restart
     * already owns the exit.
     */
    restartInSafeMode(): Promise<{ started: boolean }>;
    /** Log, once per document, what startup was still waiting on when the stuck card appeared. */
    reportStartupStuck(rendererStage: string): Promise<void>;
    /** Fire-and-forget skeleton-parsed reveal signal sent before module-graph eval. */
    skeletonParsed(): void;
    notifyFirstInteractive(): Promise<void>;
    notifyViewPainted(): Promise<void>;
    notifyWarmViewPainted(): Promise<void>;
    onMenuAction(callback: (payload: { actionId: string; args?: unknown }) => void): () => void;
    reloadConfig(): Promise<{ success: boolean }>;
    onConfigReloaded(callback: () => void): () => void;
    /** This machine's saved grid layout, after any view changes it (#14700). */
    onPanelGridConfigChanged(
      callback: (config: import("../config.js").PanelGridConfig) => void
    ): () => void;
    /**
     * Subscribe to the post-reveal repaint signal (#10362). Main fires this
     * after it detaches the warm anti-flash bridge and focuses the cached view,
     * i.e. once the view is the composited foreground surface. The renderer
     * re-runs its terminal redraw then, since the wake fan-out driven by
     * visibilitychange/resume ran while the view was still occluded.
     */
    onViewRevealed(callback: (payload?: { switchId?: string }) => void): () => void;
    /**
     * Subscribe to the warm-activation wake signal. Main fires this the moment
     * it re-attaches a cached view behind the anti-flash bridge (or reveals it
     * directly when there is no bridge). A detached `setVisible(false)` view
     * never receives `visibilitychange`/`resume` on reattach, so without this
     * explicit trigger the wake fan-out — and the `notifyWarmViewPainted` gate
     * release it ends with — only ran when Chromium happened to emit a
     * lifecycle event (the Efficiency-profile freeze path), and every other
     * warm swap stalled until the warm paint gate's hard timeout.
     */
    onViewWarmActivated(callback: (payload?: { switchId?: string }) => void): () => void;
    onViewCached(callback: () => void): () => void;
    /**
     * Whether main currently has this view cached. The three signals above are
     * non-replaying `ipcRenderer.on` edges, and a cold switch is released at
     * the pre-React skeleton — so a switch storm can cache a view before its
     * module graph evaluates and subscribes, losing the edge entirely. Preload
     * latches the state from its own evaluation onward (before any page
     * script), making this the authoritative snapshot a late subscriber seeds
     * from (#11212).
     */
    isViewCached?(): boolean;
    /**
     * Run `callback` on every cached edge, before the `onViewCached`
     * subscribers. While any is registered, main keeps the view unfrozen and
     * out of eviction's reach until every promise returned for that edge
     * settles, or its bounded wait runs out (#15633). A flush already started
     * keeps that hold after its unsubscribe.
     */
    onViewCachedFlush?(callback: () => void | Promise<unknown>): () => void;
  };
  // menu is generated — see GeneratedElectronAPI.
  logs: {
    getAll(filters?: LogFilterOptions): Promise<LogEntry[]>;
    getSources(): Promise<string[]>;
    clear(): Promise<void>;
    openFile(): Promise<void>;
    setVerbose(enabled: boolean): Promise<void>;
    getVerbose(): Promise<boolean>;
    onEntry(callback: (entry: LogEntry) => void): () => void;
    onBatch(callback: (entries: LogEntry[]) => void): () => void;
    write(
      level: "debug" | "info" | "warn" | "error",
      message: string,
      context?: Record<string, unknown>
    ): Promise<void>;
    writeBatch(
      entries: Array<{
        level: "debug" | "info" | "warn" | "error";
        message: string;
        context?: Record<string, unknown>;
      }>
    ): Promise<void>;
    getDefaultLevel(): Promise<string>;
    getLevelOverrides(): Promise<Record<string, string>>;
    setLevelOverrides(overrides: Record<string, string>): Promise<{ success: boolean }>;
    clearLevelOverrides(): Promise<{ success: boolean }>;
    onLevelOverridesChanged(callback: (overrides: Record<string, string>) => void): () => void;
    getRegistry(): Promise<string[]>;
  };
  errors: {
    onError(callback: (error: ErrorRecord) => void): () => void;
    retry(errorId: string, action: RetryAction, args?: Record<string, unknown>): Promise<void>;
    cancelRetry(errorId: string): void;
    onRetryProgress(callback: (payload: RetryProgressPayload) => void): () => void;
    openLogs(): Promise<void>;
    getPending(): Promise<ErrorRecord[]>;
  };
  // getEvents / getFiltered / clear come from GeneratedElectronAPI; the
  // remaining methods are renderer-only subscription helpers.
  eventInspector: GeneratedElectronAPI["eventInspector"] & {
    subscribe(): void;
    unsubscribe(): void;
    onEventBatch(callback: (events: EventRecord[]) => void): () => void;
  };
  events: {
    emit(eventType: string, payload: unknown): Promise<void>;
    on<K extends keyof IpcEventBusMap>(
      name: K,
      callback: (payload: IpcEventBusMap[K]) => void
    ): () => void;
  };
  project: {
    getAll(): Promise<Project[]>;
    getCurrent(): Promise<Project | null>;
    add(path: string, options?: ProjectAddOptions): Promise<Project>;
    remove(projectId: string): Promise<void>;
    update(projectId: string, updates: Partial<Project>): Promise<Project>;
    switch(
      projectId: string,
      outgoingState?: ProjectSwitchOutgoingState,
      options?: {
        focusIntent?: import("./project.js").ProjectFocusOnActivateIntent;
        trace?: import("./project.js").ProjectSwitchTrace;
        ignoreMemoryPressure?: boolean;
        /** The person chose to go to the project in the window keeping it cached (#16724). */
        showInOtherWindow?: boolean;
      }
    ): Promise<ProjectSwitchResult>;
    /**
     * Hover-prefetch trigger for the project switcher palette. Fire-and-forget:
     * the main process builds the `HydrateResult` for the given project and
     * caches it so the next `app:hydrate` call from the new project view
     * resolves as a cache hit. Errors are swallowed in the cache layer.
     */
    prefetchHydrate(projectId: string): Promise<void>;
    openDialog(): Promise<string | null>;
    onSwitch(callback: (payload: import("./project.js").ProjectSwitchPayload) => void): () => void;
    onWorktreeLoadStatus(
      callback: (payload: { projectId: string; worktreeLoadError: string | null }) => void
    ): () => void;
    onOpenGitInitDialog(callback: (payload: { directoryPath: string }) => void): () => void;
    onFocusOnActivate(
      callback: (payload: import("./project.js").ProjectFocusOnActivateIntent) => void
    ): () => void;
    /** Main asks whether this view holds work that would not survive its teardown. */
    onPanelRecoveryQuery(callback: (requestId: string) => void): () => void;
    replyPanelRecovery(requestId: string, holding: boolean): void;
    /** The same answer, pushed whenever it changes, for eviction to read without asking. */
    reportPanelRecoveryState(holding: boolean): void;
    onBackgroundResize(callback: (payload: { width: number; height: number }) => void): () => void;
    onUpdated(callback: (project: Project) => void): () => void;
    /** A project was put to sleep — a window showing it drops to no-project. */
    onSlept(callback: (projectId: string) => void): () => void;
    onRemoved(callback: (projectId: string) => void): () => void;
    getSettings(projectId: string): Promise<ProjectSettings>;
    saveSettings(projectId: string, settings: ProjectSettings): Promise<void>;
    /**
     * Add a host to the browser panel's allow-list, merged into the settings on
     * disk in Main rather than saved over them. Resolves to the list as saved.
     */
    addBrowserAllowedHost(projectId: string, hostname: string): Promise<string[]>;
    detectRunners(projectId: string): Promise<RunCommand[]>;
    /**
     * List all git remotes for a working directory, with an optional parsed
     * owner/repo for remotes whose URL looks like a forge repo. Provider-
     * agnostic replacement for the legacy `github.listRemotes` (#8456).
     */
    listRemotes(cwd: string): Promise<import("./forge.js").RemoteInfo[]>;
    /**
     * Close/background a project.
     * @param projectId - Project ID to close
     * @param options - Optional: { killTerminals: true } to kill running terminals (default: false, just backgrounds)
     */
    close(projectId: string, options?: { killTerminals?: boolean }): Promise<ProjectCloseResult>;
    /**
     * Put one project to sleep the way quitting puts them all to sleep —
     * gracefully kills its PTYs preserving their sessions, writes each captured
     * agent session id back into the saved panel snapshots, journals a resume
     * record per agent, then reclaims its cached renderer views and workspace
     * host. Keeps the project in the list as `closed` with its layout intact for
     * a non-destructive reopen. Accepts the project that is on screen: that
     * window keeps its view and drops to the no-project state in the renderer.
     * `options` carries what the user's request saw of its agents (#17886).
     */
    sleepProject(projectId: string, options?: ProjectSleepOptions): Promise<ProjectSleepResult>;
    /**
     * Reopen a background project, making it the active project.
     * Terminals that were running in the background will be reconnected.
     */
    reopen(
      projectId: string,
      outgoingState?: ProjectSwitchOutgoingState,
      options?: {
        trace?: import("./project.js").ProjectSwitchTrace;
        ignoreMemoryPressure?: boolean;
        /** The person chose to go to the project in the window keeping it cached (#16724). */
        showInOtherWindow?: boolean;
      }
    ): Promise<ProjectSwitchResult>;
    getStats(projectId: string): Promise<ProjectStats>;
    getBulkStats(projectIds: string[]): Promise<BulkProjectStats>;
    getNotificationOverrides(
      projectIds: string[]
    ): Promise<Record<string, Partial<NotificationSettings>>>;
    onStatsUpdated(callback: (stats: ProjectStatusMap) => void): () => void;
    createFolder(
      parentPath: string,
      folderName: string,
      template?: import("../plugin.js").ProjectTemplateSelection
    ): Promise<string>;
    initGit(directoryPath: string): Promise<void>;
    /** Initialize git repository with progress events */
    initGitGuided(options: GitInitOptions): Promise<GitInitResult>;
    /** Subscribe to git init progress events */
    onInitGitProgress(callback: (event: GitInitProgressEvent) => void): () => void;
    /** Clone a git repository from a URL */
    cloneRepo(options: CloneRepoOptions): Promise<CloneRepoResult>;
    /** Subscribe to clone progress events */
    onCloneProgress(callback: (event: CloneRepoProgressEvent) => void): () => void;
    /** Cancel an in-progress clone operation */
    cancelClone(opId?: string): Promise<void>;
    getRecipes(
      projectId: string
    ): Promise<{ recipes: TerminalRecipe[]; collisions: RecipeNameCollision[] }>;
    saveRecipes(projectId: string, recipes: TerminalRecipe[]): Promise<void>;
    addRecipe(projectId: string, recipe: TerminalRecipe): Promise<void>;
    updateRecipe(
      projectId: string,
      recipeId: string,
      updates: Partial<Omit<TerminalRecipe, "id" | "projectId" | "createdAt">>
    ): Promise<void>;
    deleteRecipe(projectId: string, recipeId: string): Promise<void>;
    exportRecipeToFile(name: string, json: string): Promise<boolean>;
    importRecipeFromFile(): Promise<{ fileName: string; json: string } | null>;
    getInRepoRecipes(projectId: string): Promise<TerminalRecipe[]>;
    syncInRepoRecipes(projectId: string, recipes: TerminalRecipe[]): Promise<void>;
    updateInRepoRecipe(
      projectId: string,
      recipe: TerminalRecipe,
      previousName?: string,
      options?: { force?: boolean }
    ): Promise<void>;
    deleteInRepoRecipe(projectId: string, recipeName: string): Promise<void>;
    getInRepoPresets(projectId: string): Promise<Record<string, AgentPreset[]>>;
    /**
     * Get saved terminal snapshots for a project (per-project panel state).
     * Used for restoring panel layout when switching projects.
     */
    getTerminals(projectId: string): Promise<TerminalSnapshot[]>;
    /**
     * Save terminal snapshots for a project (per-project panel state).
     * Used for preserving panel layout when switching away from a project.
     * `changedIds`/`removedIds` describe what this renderer changed relative to
     * its last-persisted baseline so Main can merge concurrent writes from
     * sibling windows of the same project (#11350). Omit both for a full replace.
     * `fieldEdits` names, per entry, which fields Main may also author that this
     * renderer actually changed — those move, the rest keep their on-disk value
     * (#11461).
     */
    setTerminals(
      projectId: string,
      terminals: TerminalSnapshot[],
      changedIds?: string[],
      removedIds?: string[],
      fieldEdits?: IdArrayFieldEdit[]
    ): Promise<void>;
    /**
     * Get terminal dimensions for a project.
     * Used for restoring terminal sizes when switching to a project.
     */
    getTerminalSizes(projectId: string): Promise<Record<string, { cols: number; rows: number }>>;
    /**
     * Save terminal dimensions for a project.
     * Used for preserving terminal sizes when switching away from a project.
     */
    setTerminalSizes(
      projectId: string,
      terminalSizes: Record<string, { cols: number; rows: number }>
    ): Promise<void>;
    /**
     * Get draft inputs for a project.
     * Used for restoring hybrid input bar drafts when switching to a project.
     */
    getDraftInputs(projectId: string): Promise<Record<string, string>>;
    /**
     * Save draft inputs for a project.
     * Used for preserving hybrid input bar drafts when switching away from a
     * project and when a view is torn down (window close, #11352).
     * `changedIds`/`removedIds` (terminal ids) let Main merge concurrent writes
     * from sibling windows of the same project instead of full-replacing the
     * record. Omit both for a legacy full replace.
     */
    setDraftInputs(
      projectId: string,
      draftInputs: Record<string, string>,
      changedIds?: string[],
      removedIds?: string[]
    ): Promise<void>;
    /**
     * Get tab groups for a project.
     * Used for restoring tab groups when switching to a project.
     */
    getTabGroups(projectId: string): Promise<TabGroup[]>;
    /**
     * Save tab groups for a project.
     * Used for persisting tab group state per-project. `changedIds`/`removedIds`
     * merge concurrent writes from sibling windows of the same project (#11350).
     */
    setTabGroups(
      projectId: string,
      tabGroups: TabGroup[],
      changedIds?: string[],
      removedIds?: string[]
    ): Promise<void>;
    /**
     * Get focus mode state for a project.
     * Used for restoring focus mode when switching projects.
     */
    getFocusMode(projectId: string): Promise<{
      focusMode: boolean;
      focusPanelState?: { sidebarWidth: number; diagnosticsOpen: boolean };
    }>;
    /**
     * Set focus mode state for a project.
     * Used for persisting focus mode per-project.
     */
    setFocusMode(
      projectId: string,
      focusMode: boolean,
      focusPanelState?: { sidebarWidth: number; diagnosticsOpen: boolean }
    ): Promise<void>;
    /**
     * Enable in-repo settings mode: writes current identity and settings to .daintree/,
     * then sets project.inRepoSettings = true.
     */
    enableInRepoSettings(projectId: string): Promise<Project>;
    /**
     * Disable in-repo settings mode: clears project.inRepoSettings flag.
     * Does NOT delete .daintree/ files.
     */
    disableInRepoSettings(projectId: string): Promise<Project>;
    /**
     * Checks all non-active projects for missing directories.
     * Updates status to "missing" for projects whose paths no longer exist,
     * and resets "missing" back to "closed" for paths that are accessible again.
     * Returns the IDs of projects newly marked as missing.
     */
    checkMissing(): Promise<string[]>;
    /**
     * Opens a directory picker to let the user relocate a missing project.
     * Updates the stored path and resets status to "closed".
     * Returns the updated Project, or null if the user cancelled.
     */
    locate(projectId: string): Promise<Project | null>;
  };
  /**
   * Fleet-wide run snapshot. `getSnapshot` is inherited from the generated
   * namespace rather than restated, so the pull signature can't drift from
   * codegen; only the push subscription is declared by hand.
   */
  fleet: GeneratedElectronAPI["fleet"] & {
    /**
     * Subscribe to the fleet-wide run snapshot: every agent run across every
     * project and scratch, including workspaces whose renderer view has been
     * evicted. Pushed on a 5s aligned poll and debounced on agent state
     * changes, with unchanged payloads suppressed — so a subscription alone
     * never guarantees a first payload. Pair it with `getSnapshot` on mount.
     */
    onSnapshotUpdated(callback: (snapshot: import("./fleet.js").FleetSnapshot) => void): () => void;
  };
  /**
   * Canopy cards for every agent run. The pulls are generated; only the push
   * subscription is declared by hand, like `fleet`.
   */
  canopy: GeneratedElectronAPI["canopy"] & {
    onSnapshotUpdated(
      callback: (snapshot: import("./canopy.js").CanopySnapshot) => void
    ): () => void;
    /** Output of the terminal `watchTerminal` started streaming to this view. */
    onTerminalData(callback: (chunk: import("./canopy.js").CanopyTerminalData) => void): () => void;
    /** Canopy trashed a terminal this view owns: trash its pane as the user's own close would. */
    onTrashRequested(
      callback: (request: import("./canopy.js").CanopyTrashRequest) => void
    ): () => void;
    /** Canopy took back a trash of a terminal this view owns: restore its pane from the trash. */
    onRestoreRequested(
      callback: (request: import("./canopy.js").CanopyRestoreRequest) => void
    ): () => void;
    /** Canopy removed a trashed terminal this view owns for good: remove its pane from the trash. */
    onRemoveRequested(
      callback: (request: import("./canopy.js").CanopyRemoveRequest) => void
    ): () => void;
    /**
     * Canopy asks this view, one of its project's, to resume a session the user
     * closed: as the Resume Sessions palette would, answered with `resumeSettled`.
     */
    onResumeRequested(
      callback: (request: import("./canopy.js").CanopyResumeRequest) => void
    ): () => void;
    /** Canopy renamed a terminal this view owns: rename its pane as the user's own rename would. */
    onRenameRequested(
      callback: (request: import("./canopy.js").CanopyRenameRequest) => void
    ): () => void;
  };
  scratch: {
    getAll(): Promise<import("../scratch.js").Scratch[]>;
    getCurrent(): Promise<import("../scratch.js").Scratch | null>;
    create(name?: string): Promise<import("../scratch.js").Scratch>;
    update(
      scratchId: string,
      updates: { name?: string; lastOpened?: number }
    ): Promise<import("../scratch.js").Scratch>;
    remove(scratchId: string): Promise<void>;
    switch(
      scratchId: string,
      options?: { focusIntent?: import("./project.js").ProjectFocusOnActivateIntent }
    ): Promise<import("../scratch.js").Scratch | null>;
    saveAsProject(scratchId: string): Promise<import("./scratch.js").ScratchSaveAsProjectResult>;
    onUpdated(callback: (scratch: import("../scratch.js").Scratch) => void): () => void;
    onRemoved(callback: (scratchId: string) => void): () => void;
    onSwitch(callback: (payload: import("./scratch.js").ScratchSwitchPayload) => void): () => void;
  };
  globalRecipes: {
    getRecipes(): Promise<TerminalRecipe[]>;
    addRecipe(recipe: TerminalRecipe): Promise<void>;
    updateRecipe(
      recipeId: string,
      updates: Partial<Omit<TerminalRecipe, "id" | "projectId" | "createdAt" | "worktreeId">>
    ): Promise<void>;
    deleteRecipe(recipeId: string): Promise<void>;
  };
  // globalEnv keeps a positional `set(variables)` renderer signature even
  // though the IPC channel carries a wrapped `{ variables }` payload — the
  // preload shim does the translation, so it stays hand-written here.
  globalEnv: {
    get(): Promise<Record<string, string>>;
    set(variables: Record<string, string>): Promise<void>;
  };
  agentSettings: {
    get(): Promise<AgentSettings>;
    /**
     * `lockContinueAtLimitReset` keeps each preset's stored
     * `continueAtLimitReset`, for a writer that may not arm panes (#17912).
     */
    set(
      agentId: AgentId,
      settings: Partial<AgentSettingsEntry>,
      options?: { lockContinueAtLimitReset?: boolean }
    ): Promise<AgentSettings>;
    /**
     * Set the global skip-permissions override (#10432). Persisted as a
     * dot-path leaf so per-agent records aren't rewritten with defaults.
     */
    setGlobal(value: boolean): Promise<AgentSettings>;
    /** Set what restored agent panes do after a restart (#13509). */
    setResumeOnRestart(value: ResumeOnRestart): Promise<AgentSettings>;
    reset(agentId?: AgentId): Promise<AgentSettings>;
    /**
     * Mark the persisted store with the given schema version. Only called by
     * the renderer migration after every per-agent pin clear has succeeded
     * (#7673). Idempotent: a no-op when the stored version is already ≥
     * the requested value.
     */
    stampVersion(version: number): Promise<Record<string, unknown>>;
    /** Every saved change on the host, the whole slice as `get` reads it (#14700). */
    onChanged(callback: (settings: AgentSettings) => void): () => void;
  };
  userAgentRegistry: {
    get(): Promise<import("../userAgentRegistry.js").UserAgentRegistry>;
    add(
      config: import("../userAgentRegistry.js").UserAgentConfig
    ): Promise<{ success: boolean; error?: string }>;
    update(
      id: string,
      config: import("../userAgentRegistry.js").UserAgentConfig
    ): Promise<{ success: boolean; error?: string }>;
    remove(id: string): Promise<{ success: boolean; error?: string }>;
  };
  agentHelp: {
    get(request: AgentHelpRequest): Promise<AgentHelpResult>;
  };
  // getState comes from GeneratedElectronAPI; onServiceChanged is a renderer-only subscription.
  connectivity: GeneratedElectronAPI["connectivity"] & {
    onServiceChanged(
      callback: (payload: import("./connectivity.js").ServiceConnectivityPayload) => void
    ): () => void;
  };
  // get / set / migrateLegacy come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  agentDefaults: GeneratedElectronAPI["agentDefaults"] & {
    onChanged(
      callback: (snapshot: import("./agentDefaults.js").AgentDefaultsSnapshot) => void
    ): () => void;
  };
  // list / choose / reset come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  agentCliCopies: GeneratedElectronAPI["agentCliCopies"] & {
    onChanged(callback: (change: { agentId: string }) => void): () => void;
  };
  // list / check / run come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  agentUpdates: GeneratedElectronAPI["agentUpdates"] & {
    onChanged(callback: () => void): () => void;
  };
  // snapshot comes from GeneratedElectronAPI; onChanged hears every changed check (#18466).
  cliAvailability: GeneratedElectronAPI["cliAvailability"] & {
    onChanged(callback: (snapshot: CliAvailabilitySnapshot) => void): () => void;
  };
  // preview / setEnabled / takeReceipts / ackReceipts come from GeneratedElectronAPI.
  mergedWorktreeCleanup: GeneratedElectronAPI["mergedWorktreeCleanup"] & {
    onReceiptsReady(callback: () => void): () => void;
  };
  // get / set come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  agentToolbarPins: GeneratedElectronAPI["agentToolbarPins"] & {
    onChanged(
      callback: (snapshot: import("./agentToolbarPins.js").AgentToolbarPinsSnapshot) => void
    ): () => void;
  };
  // list / create / update / remove come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  inferenceEndpoints: GeneratedElectronAPI["inferenceEndpoints"] & {
    onChanged(
      callback: (snapshot: import("./inferenceEndpoints.js").InferenceEndpointsSnapshot) => void
    ): () => void;
  };
  // setFollowing / getTracking / setTracking come from GeneratedElectronAPI; the rest are renderer-only subscriptions.
  agentUsage: GeneratedElectronAPI["agentUsage"] & {
    onChanged(
      callback: (snapshot: import("./agentUsage.js").AgentUsageSnapshot) => void
    ): () => void;
    onTrackingChanged(
      callback: (snapshot: import("./agentUsage.js").AgentUsageTrackingSnapshot) => void
    ): () => void;
  };
  // start / getJob / stop / retry come from GeneratedElectronAPI; onJobUpdated is a renderer-only subscription.
  projectClone: GeneratedElectronAPI["projectClone"] & {
    onJobUpdated(
      callback: (snapshot: import("./projectClone.js").ProjectCloneJobSnapshot) => void
    ): () => void;
  };
  // getSnapshot comes from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  projectPresence: GeneratedElectronAPI["projectPresence"] & {
    onChanged(callback: () => void): () => void;
  };
  // watch / unwatch come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  onlineOnlyFiles: GeneratedElectronAPI["onlineOnlyFiles"] & {
    onChanged(
      callback: (files: import("../onlineOnlyFiles.js").ProjectOnlineOnlyFiles) => void
    ): () => void;
  };
  // get / setLevel / answerSuggestion come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  projectPresentation: GeneratedElectronAPI["projectPresentation"] & {
    onChanged(
      callback: (snapshot: import("./projectPresentation.js").ProjectPresentationSnapshot) => void
    ): () => void;
  };
  // get / setTheme / answerSuggestion / resetSuggestion come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  projectTheme: GeneratedElectronAPI["projectTheme"] & {
    onChanged(
      callback: (change: import("./projectTheme.js").ProjectThemeChange) => void
    ): () => void;
  };
  // hydrate / set come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  worktreeTitles: GeneratedElectronAPI["worktreeTitles"] & {
    onChanged(
      callback: (snapshot: import("./worktreeTitles.js").WorktreeTitlesSnapshot) => void
    ): () => void;
  };
  // hydrate / capture / mark / markCaptured / clear / compare come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  reviewMarks: GeneratedElectronAPI["reviewMarks"] & {
    onChanged(
      callback: (snapshot: import("./reviewMarks.js").ReviewMarksSnapshot) => void
    ): () => void;
  };
  // list / create / update / setEnabled / setSwitches / remove / runNow come from GeneratedElectronAPI; onChanged is a renderer-only subscription.
  schedules: GeneratedElectronAPI["schedules"] & {
    onChanged(callback: (snapshot: import("./schedules.js").SchedulesSnapshot) => void): () => void;
    /**
     * Main asking this view to launch a scheduled run (#15978). Answer each
     * request once with {@link sendLaunchResponse}, correlated by `requestId`.
     */
    onLaunchRequest(
      callback: (request: import("./schedules.js").ScheduledLaunchViewRequest) => void
    ): () => void;
    sendLaunchResponse(response: import("./schedules.js").ScheduledLaunchViewResponse): void;
    /** Main asking this view to apply a scheduled run's done policy to its pane (#15982). */
    onFinishRequest(
      callback: (request: import("./schedules.js").ScheduledRunFinishRequest) => void
    ): () => void;
    /** Main closed a scheduled run's terminal to replace it (#15980); drop the run's pane. */
    onRunClosed(
      callback: (push: import("./schedules.js").ScheduledRunClosedPush) => void
    ): () => void;
  };
  // set / list come from GeneratedElectronAPI; the rest is main asking this view (#16171).
  terminalWhenDone: GeneratedElectronAPI["terminalWhenDone"] & {
    onChanged(
      callback: (change: import("./terminalWhenDone.js").TerminalWhenDoneChange) => void
    ): () => void;
    /** Main asking this view to move or remove an armed terminal's pane. */
    onFinishRequest(
      callback: (request: import("./terminalWhenDone.js").TerminalWhenDoneFinishRequest) => void
    ): () => void;
    /** Main asking whether someone is using a pane; answer each once with {@link sendInUseReply}. */
    onInUseQuery(
      callback: (query: import("./terminalWhenDone.js").TerminalWhenDoneInUseQuery) => void
    ): () => void;
    sendInUseReply(reply: import("./terminalWhenDone.js").TerminalWhenDoneInUseReply): void;
  };
  // set / list come from GeneratedElectronAPI (#17909).
  codexLimitContinue: GeneratedElectronAPI["codexLimitContinue"] & {
    onChanged(
      callback: (change: import("../codexLimitContinuation.js").CodexLimitContinueChange) => void
    ): () => void;
  };
  // hold / withdraw / sendNow / list come from GeneratedElectronAPI (#16379).
  composerHold: GeneratedElectronAPI["composerHold"] & {
    onChanged(
      callback: (change: import("./composerHold.js").ComposerHoldChange) => void
    ): () => void;
  };
  // publish / list / command / dismiss come from GeneratedElectronAPI (#17085).
  bulkWorktreeRuns: GeneratedElectronAPI["bulkWorktreeRuns"] & {
    onChanged(
      callback: (change: import("./bulkWorktreeRuns.js").BulkWorktreeRunsChanged) => void
    ): () => void;
    onCommand(
      callback: (command: import("./bulkWorktreeRuns.js").BulkWorktreeRunCommand) => void
    ): () => void;
  };
  // ensure / restart / stop / getState etc. come from GeneratedElectronAPI;
  // onStateChanged is a renderer-only subscription.
  devPreview: GeneratedElectronAPI["devPreview"] & {
    onStateChanged(callback: (data: DevPreviewStateChangedPayload) => void): () => void;
    onAllSessionsChanged(callback: (data: DevPreviewAllSessionsPayload) => void): () => void;
  };
  sitePreview: GeneratedElectronAPI["sitePreview"];
  // The invoke methods come from GeneratedElectronAPI; these are the two
  // pushes: a core binding's traffic, and a workspace's source changes.
  elementPicker: GeneratedElectronAPI["elementPicker"] & {
    onEvent(
      callback: (data: import("./elementPicker.js").ElementPickerPushPayload) => void
    ): () => void;
    onSourceChanged(
      callback: (data: import("./elementPicker.js").ElementPickerSourceChangedPush) => void
    ): () => void;
  };
  git: GeneratedElectronAPI["git"] & {
    getFileDiff(
      cwd: string,
      filePath: string,
      status: GitStatus,
      ignoreWhitespace?: boolean,
      window?: {
        offset?: number;
        maxBytes?: number;
        side?: import("../git.js").GitDiffSide;
      }
    ): Promise<import("./git.js").GitFileDiffResult>;
    getProjectPulse(options: {
      worktreeId: string;
      rangeDays: import("../pulse.js").PulseRangeDays;
      includeDelta?: boolean;
      includeRecentCommits?: boolean;
      forceRefresh?: boolean;
    }): Promise<import("../pulse.js").ProjectPulse>;
    listCommits(options: {
      cwd: string;
      search?: string;
      branch?: string;
      skip?: number;
      limit?: number;
      includeTotal?: boolean;
    }): Promise<import("../git.js").GitCommitListResponse>;
    stageFile(cwd: string, filePath: string): Promise<void>;
    unstageFile(cwd: string, filePath: string): Promise<void>;
    stageFiles(cwd: string, filePaths: string[]): Promise<void>;
    unstageFiles(cwd: string, filePaths: string[]): Promise<void>;
    stageAll(cwd: string): Promise<void>;
    unstageAll(cwd: string): Promise<void>;
    /**
     * Commit what is staged.
     *
     * `review` is what a Commit & push confirm showed (#17563): with it the
     * commit refuses (`commit-review-stale`) unless the worktree is still on
     * that branch, at that commit, with exactly those changes staged, and the
     * result carries the identity of what the commit actually contains. Omit
     * it only where no confirm previewed the commit.
     */
    commit(
      cwd: string,
      message: string,
      review?: import("../git.js").GitCommitReview
    ): Promise<import("../git.js").GitCommitResult>;
    /**
     * Push the checked-out branch to its push destination.
     *
     * `review` is what a confirm showed (#15646): with it the push refuses
     * (`push-review-stale`) unless the worktree is still on that branch at that
     * commit going to that destination, and publishes that commit. Omit it only
     * where no confirm previewed the push.
     */
    push(
      cwd: string,
      setUpstream?: boolean,
      opId?: string,
      review?: import("../git.js").GitPushReview
    ): Promise<void>;
    /**
     * Pull the branch's upstream and rebase onto it.
     *
     * `review` is what a confirm showed (#17188): with it the pull refuses
     * (`pull-rebase-review-stale`) unless the worktree is still on that branch
     * at that commit. Omit it only where no confirm previewed the pull.
     */
    pullRebase(cwd: string, review?: import("../git.js").GitPullRebaseReview): Promise<void>;
    forcePushWithLease(cwd: string, branchName: string, leaseSha: string): Promise<void>;
    listRemoteCommits(
      cwd: string,
      branchName: string,
      limit?: number
    ): Promise<import("../git.js").GitRemoteCommitPreview>;
    /** `includeStaged` also reads what is staged on the previewed tip (#17563). */
    listPushCommits(
      cwd: string,
      branchName: string,
      limit?: number,
      options?: { includeStaged?: boolean }
    ): Promise<import("../git.js").GitPushCommitPreview>;
    listRebaseCommits(
      cwd: string,
      branchName: string,
      limit?: number
    ): Promise<import("../git.js").GitRebaseCommitPreview>;
    /**
     * The commits a base-branch integration would act on (#12092).
     *
     * Distinct from `listRebaseCommits`, which measures against the branch's
     * OWN upstream: this measures against the base branch the worktree card
     * shows a behind count for, and `kind` decides the direction.
     */
    listBaseIntegrationCommits(
      cwd: string,
      baseBranch: string,
      kind: import("../git.js").GitBaseIntegrationKind,
      limit?: number
    ): Promise<import("../git.js").GitBaseIntegrationCommitPreview>;
    /**
     * Replay this worktree's commits on top of the base branch's ref.
     *
     * `expected*Oid` pin the operation to the commits a confirm dialog
     * previewed: the write refuses if either moved. Omit both when there was no
     * preview to bind to.
     */
    rebaseOntoBase(
      cwd: string,
      baseBranch: string,
      expected?: { branch?: string; headOid?: string; baseOid?: string }
    ): Promise<void>;
    /** Merge the base branch's ref into this worktree's branch. */
    mergeBaseIntoBranch(
      cwd: string,
      baseBranch: string,
      expected?: { branch?: string; headOid?: string; baseOid?: string }
    ): Promise<void>;
    onPushProgress(callback: (event: PushProgressEvent) => void): () => void;
    getStagingStatus(cwd: string): Promise<StagingStatus>;
    /**
     * `expected` is the operation the user chose, from the status they saw:
     * the handler refuses with `repo-operation-changed`, running no git, unless
     * that same operation is still in progress. Every surface that shows an
     * operation passes one; it is omitted only by a caller that showed none
     * (an agent, the palette's generic command), which acts on what it finds.
     */
    abortRepositoryOperation(cwd: string, expected?: RepoOperationPin): Promise<void>;
    continueRepositoryOperation(cwd: string, expected?: RepoOperationPin): Promise<void>;
    scanConflictMarkers(
      cwd: string,
      filePaths: string[]
    ): Promise<import("./git.js").ConflictMarkerScanEntry[]>;
    checkoutOursTheirs(
      cwd: string,
      filePath: string,
      choice: import("../git.js").ConflictSideChoice
    ): Promise<void>;
    compareWorktrees(
      cwd: string,
      branch1: string,
      branch2: string,
      filePath?: string,
      useMergeBase?: boolean,
      ignoreWhitespace?: boolean,
      contextLines?: number,
      oldPath?: string
    ): Promise<import("./git.js").CrossWorktreeDiffResult | string>;
    getUsername(cwd: string): Promise<string | null>;
    getWorkingDiff(cwd: string, type: "unstaged" | "staged" | "head"): Promise<string>;
    markSafeDirectory(path: string): Promise<void>;
  };
  terminalConfig: {
    get(): Promise<TerminalConfig>;
    setScrollback(scrollbackLines: number): Promise<void>;
    setPerformanceMode(performanceMode: boolean): Promise<void>;
    setFontSize(fontSize: number): Promise<void>;
    setFontFamily(fontFamily: string): Promise<void>;
    setHybridInputEnabled(enabled: boolean): Promise<void>;
    setHybridInputAutoFocus(enabled: boolean): Promise<void>;
    setColorScheme(schemeId: string): Promise<void>;
    setCustomSchemes(schemes: unknown): Promise<void>;
    setRecentSchemeIds(ids: string[]): Promise<void>;
    importColorScheme(): Promise<
      | {
          ok: true;
          scheme: {
            id: string;
            name: string;
            type: "dark" | "light";
            colors: Record<string, string>;
          };
        }
      | { ok: false; errors: string[] }
    >;
    setScreenReaderMode(mode: "auto" | "on" | "off"): Promise<void>;
    setResourceMonitoring(enabled: boolean): Promise<void>;
    setMemoryLeakDetection(enabled: boolean): Promise<void>;
    setMemoryLeakAutoRestartThresholdMb(thresholdMb: number): Promise<void>;
    setCachedProjectViews(cachedProjectViews: number): Promise<void>;
    setOsc52ClipboardEnabled(enabled: boolean): Promise<void>;
    onChanged(callback: (change: import("./config.js").TerminalConfigChange) => void): () => void;
  };
  // getEnabled comes from GeneratedElectronAPI; onSupportChanged is a
  // renderer-only subscription.
  recentDictations: GeneratedElectronAPI["recentDictations"] & {
    /** Fires when any view records or settles a dictation; carries no text, so re-read the list. */
    onChanged(callback: () => void): () => void;
  };
  accessibility: GeneratedElectronAPI["accessibility"] & {
    onSupportChanged(callback: (data: { enabled: boolean }) => void): () => void;
  };
  // export / previewImport / applyImport come from GeneratedElectronAPI;
  // onImported is a renderer-only subscription (#11889).
  configBundle: GeneratedElectronAPI["configBundle"] & {
    onImported(callback: () => void): () => void;
  };
  webview: {
    /** Freeze or unfreeze a webview's JS execution via CDP Page.setWebLifecycleState */
    setLifecycleState(webContentsId: number, frozen: boolean): Promise<void>;
    /** Register a webview's webContentsId with its panel ID for dialog routing */
    registerPanel(webContentsId: number, panelId: string, kind?: string): Promise<void>;
    /** Respond to a JavaScript dialog (alert/confirm/prompt) shown by a webview */
    respondToDialog(dialogId: string, confirmed: boolean, response?: string): Promise<void>;
    /** Subscribe to dialog requests from webview guests */
    onDialogRequest(
      callback: (payload: {
        dialogId: string;
        panelId: string;
        type: "alert" | "confirm" | "prompt";
        message: string;
        defaultValue: string;
        /**
         * Host of the frame that raised the dialog, or null when it has no host worth
         * claiming (data:, blob:, about:). Never guessed — an attribution that can lie
         * is worse than none.
         */
        origin: string | null;
      }) => void
    ): () => void;
    /** Subscribe to dialog-dismiss events — guest navigated away or its renderer crashed */
    onDialogDismiss(callback: (payload: { panelId: string }) => void): () => void;
    /**
     * Tell main whether this view's find bar over a panel is open, so an
     * Escape from that panel's guest closes the bar without the page also
     * acting on it.
     */
    setFindOpen(panelId: string, open: boolean): Promise<void>;
    /** Subscribe to find-in-page shortcuts forwarded from focused webview guests */
    onFindShortcut(
      callback: (payload: { panelId: string; shortcut: "find" | "next" | "prev" | "close" }) => void
    ): () => void;
    /** Subscribe to reload shortcut (Cmd/Ctrl+R) forwarded from focused webview guests */
    onReloadShortcut(callback: (payload: { panelId: string }) => void): () => void;
    /** Subscribe to close shortcut (Cmd/Ctrl+W) forwarded from focused webview guests */
    onCloseShortcut(callback: (payload: { panelId: string }) => void): () => void;
    /** Subscribe to blocked cross-origin navigation events from webview guests */
    onNavigationBlocked(
      callback: (payload: { panelId: string; url: string; canOpenExternal: boolean }) => void
    ): () => void;
    /** Subscribe to unresponsive events from webview guest render processes */
    onUnresponsive(callback: (payload: { panelId: string }) => void): () => void;
    onResponsive(callback: (payload: { panelId: string }) => void): () => void;
    /** Start OAuth loopback flow: system browser for IdP, ephemeral server for callback, CDP for token exchange */
    startOAuthLoopback(
      authUrl: string,
      panelId: string,
      webContentsId: number,
      sessionStorageSnapshot?: Array<[string, string]>
    ): Promise<
      | {
          success: true;
          callbackUrl: string;
          loopbackRedirectUri: string;
          originalRedirectUri: string;
        }
      | {
          success: false;
          cause: "cancelled" | "timed-out" | "server-error" | "open-external-failed";
        }
    >;
    /** Cancel an in-progress OAuth loopback flow for a panel */
    cancelOAuthLoopback(panelId: string): Promise<void>;
    /** Subscribe to OAuth loopback phase transitions from main process */
    onOAuthLoopbackStatus(
      callback: (payload: {
        panelId: string;
        phase: "token-exchange-intercepted" | "completed" | "timed-out" | "error";
        message?: string;
      }) => void
    ): () => void;
    /** Start CDP console capture for a webview panel */
    startConsoleCapture(webContentsId: number, paneId: string): Promise<void>;
    /** Stop CDP console capture for a webview panel */
    stopConsoleCapture(webContentsId: number, paneId: string): Promise<void>;
    /** Clear tracked object references for a webview panel */
    clearConsoleCapture(webContentsId: number, paneId: string): Promise<void>;
    /**
     * Fetch properties for a CDP remote object. `paneId`/`rowId` name the
     * console row that owns the handle, so main can attribute the nested
     * handles this returns and release them when that row is evicted.
     */
    getConsoleProperties(
      webContentsId: number,
      paneId: string,
      rowId: number,
      objectId: string
    ): Promise<import("./webviewConsole.js").CdpGetPropertiesResult>;
    /** Subscribe to structured console messages */
    onConsoleMessage(
      callback: (row: import("./webviewConsole.js").SerializedConsoleRow) => void
    ): () => void;
    /** Subscribe to execution context cleared events (navigation) */
    onConsoleContextCleared(
      callback: (payload: { paneId: string; navigationGeneration: number }) => void
    ): () => void;
    /** Reload a webview bypassing HTTP cache */
    reloadIgnoringCache(webContentsId: number, panelId: string): Promise<void>;
    /**
     * Read the current scroll position from Blink layout — works on frozen
     * pages. Resolves `null` when the position could not be read at all, which
     * callers must distinguish from a genuine `0` (page is at the top).
     */
    getScrollPosition(webContentsId: number): Promise<number | null>;
    /**
     * Apply (or, with `emulation: null`, clear) device emulation on a webview
     * guest: viewport metrics, DPR, user agent and touch/pointer traits.
     */
    setDeviceEmulation(
      payload: import("./webviewEmulation.js").DeviceEmulationRequest
    ): Promise<{ applied: boolean }>;
    /**
     * Capture the panel's webview viewport as a PNG, returned base64-encoded.
     * `forHost`: the window's host asked for it, so a page on this computer's
     * own network is refused.
     */
    captureScreenshot(
      panelId: string,
      options?: { forHost?: boolean }
    ): Promise<{ pngBase64: string; width: number; height: number }>;
    /**
     * Capture the panel's page cropped to one box, given in the page's CSS
     * pixels against its own viewport size, and save it where agents read
     * pasted images. `offscreen` when the box shows nothing on screen,
     * `resized` when the page no longer has the size the box was measured at.
     */
    captureElement(
      panelId: string,
      request: {
        rect: { x: number; y: number; width: number; height: number };
        viewportWidth: number;
        viewportHeight: number;
      }
    ): Promise<
      | { status: "saved"; filePath: string; width: number; height: number }
      | { status: "offscreen" }
      | { status: "resized" }
    >;
    /** Read Chromium navigation history for the webview */
    getNavigationHistory(
      webContentsId: number
    ): Promise<import("../browser.js").BrowserNavigationHistorySnapshot>;
    /** Navigate to a specific index in Chromium's navigation history */
    goToHistoryIndex(webContentsId: number, index: number): Promise<void>;
  };
  // Invoke methods come from GeneratedElectronAPI; the rest are renderer-only subscriptions.
  keepAwake: GeneratedElectronAPI["keepAwake"] & {
    onStateChanged(callback: (state: KeepAwakeState) => void): () => void;
  };
  // Channel is `idle-terminal:*` (singular) but the renderer surface uses
  // `idleTerminals` (plural). The preload opts out of the API codegen via
  // RENDERER_API_SKIP — methods are hand-typed here against IpcInvokeMap.
  idleTerminals: {
    getConfig(): Promise<IpcInvokeMap["idle-terminal:get-config"]["result"]>;
    updateConfig(
      ...args: IpcInvokeMap["idle-terminal:update-config"]["args"]
    ): Promise<IpcInvokeMap["idle-terminal:update-config"]["result"]>;
    closeProject(
      ...args: IpcInvokeMap["idle-terminal:close-project"]["args"]
    ): Promise<IpcInvokeMap["idle-terminal:close-project"]["result"]>;
    dismissProject(
      ...args: IpcInvokeMap["idle-terminal:dismiss-project"]["args"]
    ): Promise<IpcInvokeMap["idle-terminal:dismiss-project"]["result"]>;
    onNotify(callback: (payload: IdleTerminalNotifyPayload) => void): () => void;
  };
  // Channel is `idle-background:*` but the renderer surface uses
  // `idleBackgroundAutoClose`. The preload opts out of the API codegen via
  // RENDERER_API_SKIP — methods are hand-typed here against IpcInvokeMap.
  idleBackgroundAutoClose: {
    getConfig(): Promise<IpcInvokeMap["idle-background:get-config"]["result"]>;
    updateConfig(
      ...args: IpcInvokeMap["idle-background:update-config"]["args"]
    ): Promise<IpcInvokeMap["idle-background:update-config"]["result"]>;
    onClosed(callback: (payload: IdleBackgroundClosedPayload) => void): () => void;
  };
  // Invoke methods come from GeneratedElectronAPI; suspend/wake are renderer-only subscriptions.
  systemSleep: GeneratedElectronAPI["systemSleep"] & {
    /** Subscribe to suspend events */
    onSuspend(callback: () => void): () => void;
    /** Subscribe to wake events with sleep duration */
    onWake(callback: (sleepDurationMs: number) => void): () => void;
  };
  /**
   * OS Do-Not-Disturb / Focus state.
   *
   * `osDndActive` is `true` when the OS reports DND/Focus active, `false`
   * when off, and `undefined` on unsupported platforms (Windows/Linux) or
   * when detection fails — fail-soft semantics. Consumers must treat
   * `undefined` as "unknown / do not gate". Used by the working-pulse audio
   * gate and the read-only toolbar tooltip; never for in-app toast
   * suppression. Invoke method comes from GeneratedElectronAPI;
   * onStateChanged is a renderer-only subscription.
   */
  osDnd: GeneratedElectronAPI["osDnd"] & {
    /** Subscribe to DND state transitions. Returns an unsubscribe function. */
    onStateChanged(callback: (payload: { osDndActive: boolean | undefined }) => void): () => void;
  };
  keybinding: {
    /** Get current keybinding overrides, numbered like the saves */
    getOverrides(): Promise<KeybindingOverridesSnapshot>;
    /** Set override for a specific action; resolves to the saved map */
    setOverride(actionId: KeyAction, combo: string[]): Promise<KeybindingOverridesSnapshot>;
    /** Remove override for a specific action (revert to default); resolves to the saved map */
    removeOverride(actionId: KeyAction): Promise<KeybindingOverridesSnapshot>;
    /** Reset all overrides to defaults; resolves to the saved map */
    resetAll(): Promise<KeybindingOverridesSnapshot>;
    /** Export current overrides to a file via save dialog; returns false if cancelled */
    exportProfile(): Promise<boolean>;
    /** Import overrides from a file via open dialog; returns import result */
    importProfile(): Promise<KeybindingImportResult>;
    /** This machine's saved overrides, the whole map, after any view changes them (#15579). */
    onOverridesChanged(callback: (snapshot: KeybindingOverridesSnapshot) => void): () => void;
  };
  worktreeConfig: {
    /** Get worktree path pattern configuration */
    get(): Promise<WorktreeConfig>;
    /** Set worktree path pattern */
    setPattern(pattern: string): Promise<WorktreeConfig>;
    /**
     * Toggle WSL-routed git for a single worktree. Persists the preference
     * and forwards to the workspace host so the next git invocation uses the
     * matching factory. Windows-only.
     */
    setWslGit(worktreeId: string, enabled: boolean): Promise<void>;
    /** Hide the WSL git suggestion banner for this worktree without enabling. */
    dismissWslBanner(worktreeId: string): Promise<void>;
    /**
     * Re-probe the WSL default distro on demand (user "Re-check") and refresh
     * eligibility across all WSL worktrees. Windows-only.
     */
    reprobeWsl(worktreeId: string): Promise<void>;
  };
  window: {
    /** Subscribe to fullscreen state changes */
    onFullscreenChange(callback: (isFullscreen: boolean) => void): () => void;
    /**
     * Toggle fullscreen: simple fullscreen on macOS, native elsewhere. Resolves to the
     * requested state, which macOS may not have settled yet — subscribe to
     * onFullscreenChange for the observed one.
     */
    toggleFullscreen(): Promise<boolean>;
    /** Reload the window via Electron webContents */
    reload(): Promise<void>;
    /** Force reload ignoring cache */
    forceReload(): Promise<void>;
    /** Toggle DevTools */
    toggleDevTools(): Promise<void>;
    /** Zoom in */
    zoomIn(): Promise<void>;
    /** Zoom out */
    zoomOut(): Promise<void>;
    /** Reset zoom */
    zoomReset(): Promise<void>;
    /** Get current zoom factor (synchronous, no IPC) */
    getZoomFactor(): number;
    /** Close window */
    close(): Promise<void>;
    /** Open a new window, optionally for a specific project path */
    openNew(projectPath?: string): Promise<void>;
    /** Subscribe to hidden webview destruction events from memory pressure */
    onDestroyHiddenWebviews(callback: (payload: { tier: 1 | 2 }) => void): () => void;
    /** Subscribe to disk space status changes */
    onDiskSpaceStatus(
      callback: (payload: {
        status: "normal" | "warning" | "critical";
        availableMb: number;
        writesSuppressed: boolean;
      }) => void
    ): () => void;
  };
  recovery: {
    /** Reload the main app from the recovery page */
    reloadApp(): Promise<void>;
    /** Reset workspace state and reload the main app from the recovery page */
    resetAndReload(): Promise<void>;
    /** Export a diagnostics bundle via save dialog. Resolves true if saved, false if cancelled. */
    exportDiagnostics(): Promise<boolean>;
    /** Open the main log file with the OS default viewer */
    openLogs(): Promise<void>;
  };
  notification: {
    /**
     * Update window title and dock badge from the panes this view counts as
     * agents waiting on the person, by panel id; main counts each once with
     * any Decisions question waiting in the same pane. `membershipOnly` marks
     * a report where only which panes wait moved, not how many.
     */
    updateBadge(state: { waitingPanelIds: string[]; membershipOnly?: boolean }): void;
    /** Get notification settings */
    getSettings(): Promise<NotificationSettings>;
    /** Update notification settings (partial update) */
    setSettings(settings: Partial<NotificationSettings>): Promise<void>;
    /** Play a sound file by name for preview */
    playSound(soundFile: string): Promise<void>;
    /** Play a UI feedback event sound by ID (routed to SoundService with variant selection) */
    playUiEvent(soundId: string): Promise<void>;
    /** Show a simple native OS notification with no navigation context */
    showNative(payload: { title: string; body: string }): void;
    /** Show a high-priority watch notification unconditionally (no focus suppression) */
    showWatchNotification(payload: {
      title: string;
      body: string;
      panelId: string;
      panelTitle: string;
      worktreeId?: string;
    }): void;
    /** Subscribe to toast notifications pushed from the main process */
    onShowToast(
      callback: (payload: import("./maps.js").MainProcessToastPayload) => void
    ): () => void;
    /** Subscribe to watch notification click → navigate events from main process */
    onWatchNavigate(
      callback: (context: { panelId: string; panelTitle: string; worktreeId?: string }) => void
    ): () => void;
    /**
     * Sync the renderer's watched panel set to main so AgentNotificationService
     * can gate on it, with the view's selected worktree when given (left as last
     * reported when omitted), so alert suppression judges this view's selection.
     */
    syncWatchedPanels(panelIds: string[], context?: { activeWorktreeId: string | null }): void;
    /** Acknowledge a waiting agent escalation (cancels pending escalation timer) */
    acknowledgeWaiting(terminalId: string): void;
    /** Acknowledge working pulse (cancels periodic pulse sound for the terminal) */
    acknowledgeWorkingPulse(terminalId: string): void;
    /**
     * Synchronize the renderer's session-mute expiry (set by "Mute 1h" / "Until morning")
     * to the main process so completion watch notifications and working-pulse sounds
     * are also suppressed until the timestamp.
     */
    setSessionMuteUntil(timestampMs: number): void;
  };
  sound: {
    /** Listen for sound trigger events from main process */
    onTrigger(
      callback: (payload: { soundFile: string; detune?: number; volume?: number }) => void
    ): () => void;
    /** Listen for sound cancel events from main process */
    onCancel(callback: () => void): () => void;
    /** Get the absolute path to the sounds directory */
    getSoundDir(): Promise<string>;
  };
  update: {
    onUpdateAvailable(callback: (info: { version: string }) => void): () => void;
    onDownloadProgress(callback: (info: { percent: number }) => void): () => void;
    onUpdateDownloaded(callback: (info: { version: string }) => void): () => void;
    quitAndInstall(): Promise<void>;
    checkForUpdates(): Promise<void>;
    getChannel(): Promise<"stable" | "nightly">;
    setChannel(channel: "stable" | "nightly"): Promise<"stable" | "nightly">;
    notifyDismiss(version: string): Promise<void>;
    getLastCheck(): Promise<number | null>;
    /**
     * Hydrate-time getter for the update the user should currently be told
     * about, so a renderer created after the one-shot `onUpdateAvailable` /
     * `onUpdateDownloaded` broadcast (a second project view, a new window, a
     * view rebuilt after LRU eviction) still learns an update is pending.
     * `null` on builds where the updater never activates, and for a version the
     * user has dismissed within the cooldown.
     */
    getLatest(): Promise<{ version: string; downloaded: boolean } | null>;
  };
  storeUpdate: {
    /** Subscribe to Store-build update notifications. Renderer hook short-circuits unless `isWindowsStore`. */
    onUpdateAvailable(callback: (info: { version: string; storeUrl: string }) => void): () => void;
    /** Hydrate-time getter so the renderer doesn't miss a detection that fired before first paint. */
    getLatest(): Promise<{ version: string; storeUrl: string } | null>;
    /** Persist that the user has seen this version so it isn't re-notified. */
    dismiss(version: string): Promise<void>;
    /** Read the user's preference for Store update notifications. */
    getSettings(): Promise<{ enabled: boolean }>;
    /** Toggle Store update notifications on/off. */
    setSettings(enabled: boolean): Promise<{ enabled: boolean }>;
  };
  appAgent: {
    /** Get the current app agent config (without API key) */
    getConfig(): Promise<Omit<AppAgentConfig, "apiKey">>;
    /** Update app agent config */
    setConfig(config: Partial<AppAgentConfig>): Promise<Omit<AppAgentConfig, "apiKey">>;
    /** Check if API key is configured */
    hasApiKey(): Promise<boolean>;
    /** Test an API key without saving it */
    testApiKey(apiKey: string): Promise<{ valid: boolean; error?: string }>;
    /** Test a model name using the stored API key */
    testModel(model: string): Promise<{ valid: boolean; error?: string }>;
    /** Listen for action dispatch requests from main process (for Assistant tool calling) */
    onDispatchActionRequest(
      callback: (payload: {
        requestId: string;
        actionId: string;
        args?: Record<string, unknown>;
        context: ActionContext;
        confirmed?: boolean;
      }) => void
    ): () => void;
    /** Send action dispatch response back to main process */
    sendDispatchActionResponse(payload: {
      requestId: string;
      result: { ok: boolean; result?: unknown; error?: { code: string; message: string } };
    }): void;
    /** Listen for action confirmation requests from main process */
    onConfirmationRequest(
      callback: (payload: {
        requestId: string;
        actionId: string;
        actionName?: string;
        args?: Record<string, unknown>;
        danger: "safe" | "confirm" | "restricted";
      }) => void
    ): () => void;
    /** Send confirmation response back to main process */
    sendConfirmationResponse(payload: { requestId: string; approved: boolean }): void;
  };
  // Invoke methods come from GeneratedElectronAPI; onPresetsUpdated is a renderer-only subscription.
  agentCapabilities: GeneratedElectronAPI["agentCapabilities"] & {
    onPresetsUpdated(
      callback: (payload: {
        agentId: string;
        presets: Array<{
          id: string;
          name: string;
          description?: string;
          env?: Record<string, string>;
          args?: string[];
          color?: string;
          dangerousEnabled?: boolean;
          customFlags?: string;
        }>;
      }) => void
    ): () => void;
  };
  agentSessionHistory: {
    // Both filters are optional and additive; omitting both returns the whole
    // retained journal (the resume palette depends on that unscoped read).
    list(worktreeId?: string, projectId?: string): Promise<AgentSessionRecord[]>;
    clear(worktreeId?: string): Promise<void>;
    getRetentionDays(): Promise<AgentSessionRetentionDays>;
    setRetentionDays(days: AgentSessionRetentionDays): Promise<void>;
    // Session bookmarks (#11288). `metadata` carries only pane-presentation
    // hints; `bookmarkedAt`/`label` are set by main.
    prepareBookmark(input: {
      terminalId: string;
      label: string;
      metadata?: Omit<AgentSessionBookmarkMetadata, "bookmarkedAt" | "label">;
    }): Promise<{ record: AgentSessionRecord }>;
    promoteBookmark(input: { sessionId: string; label: string }): Promise<AgentSessionRecord>;
    renameBookmark(input: { sessionId: string; label: string }): Promise<AgentSessionRecord>;
    deleteBookmark(input: { sessionId: string }): Promise<void>;
    listBookmarks(input?: { projectId?: string }): Promise<AgentSessionRecord[]>;
  };
  // clipboard is generated — see GeneratedElectronAPI.
  appTheme: {
    get(): Promise<AppThemeConfig>;
    setColorScheme(schemeId: string): Promise<void>;
    setCustomSchemes(schemes: unknown): Promise<void>;
    importTheme(): Promise<import("../appTheme.js").AppThemeImportResult>;
    exportTheme(scheme: import("../appTheme.js").AppColorScheme): Promise<boolean>;
    setColorVisionMode(mode: import("../appTheme.js").ColorVisionMode): Promise<void>;
    setFollowSystem(enabled: boolean): Promise<void>;
    setPreferredDarkScheme(schemeId: string): Promise<void>;
    setPreferredLightScheme(schemeId: string): Promise<void>;
    setRecentSchemeIds(ids: string[]): Promise<void>;
    setAccentColorOverride(color: string | null): Promise<void>;
    onChanged(callback: (config: AppThemeConfig) => void): () => void;
  };
  telemetry: {
    get(): Promise<{ enabled: boolean; hasSeenPrompt: boolean }>;
    setEnabled(enabled: boolean): Promise<void>;
    markPromptShown(): Promise<void>;
    track(event: string, properties: Record<string, unknown>): Promise<void>;
    preview: {
      getState(): Promise<TelemetryPreviewState>;
      toggle(active: boolean): Promise<TelemetryPreviewState>;
      subscribe(): void;
      unsubscribe(): void;
      onEventBatch(callback: (events: SanitizedTelemetryEvent[]) => void): () => void;
      onStateChanged(callback: (state: TelemetryPreviewState) => void): () => void;
    };
  };
  gpu: {
    getStatus(): Promise<{ hardwareAccelerationDisabled: boolean; angleFallbackActive: boolean }>;
    setHardwareAcceleration(enabled: boolean): Promise<void>;
  };
  // Invoke methods come from GeneratedElectronAPI; onTelemetryConsentChanged is a renderer-only subscription.
  privacy: GeneratedElectronAPI["privacy"] & {
    onTelemetryConsentChanged(
      callback: (payload: { level: "off" | "errors" | "full"; hasSeenPrompt: boolean }) => void
    ): () => void;
  };
  // sentry is generated — see GeneratedElectronAPI.
  // Invoke methods come from GeneratedElectronAPI; onChecklistPush is a renderer-only subscription.
  onboarding: GeneratedElectronAPI["onboarding"] & {
    onChecklistPush(callback: (state: ChecklistState) => void): () => void;
  };
  // shortcutHints is generated — see GeneratedElectronAPI.
  // previewCredentialImport / commitCredentialImport are generated.
  forge: GeneratedElectronAPI["forge"] & {
    /** Read the persisted forge settings (global default provider id). */
    getSettings(): Promise<{ defaultProviderId: string | null }>;
    /**
     * Persist the global default forge provider id. Pass `null` to clear the
     * default and fall back to hostname auto-match. Server treats empty
     * strings as `null`.
     */
    setDefaultProvider(providerId: string | null): Promise<{ defaultProviderId: string | null }>;
    /**
     * List forge providers contributed by currently-loaded plugins. Reflects
     * the live registry — plugins loaded after settings open should appear
     * on the next call without restart.
     */
    getProviders(): Promise<ForgeProviderEntry[]>;
    /**
     * Resolve the active forge provider for the given project, applying the
     * per-project override → global default → first hostname match precedence
     * chain. `entry` is `null` when no rule resolves (override or default
     * points at an unavailable provider, no hostname match) and `resolvedVia`
     * is `null` in lock-step. Consumers treat `entry === null` the same as
     * "no provider registered".
     *
     * `remoteUrl`, when supplied, replaces the project's `origin` for the
     * hostname-match step — used by per-remote routing UIs that need a
     * resolution per remote rather than the project default.
     */
    resolveProvider(projectId: string, remoteUrl?: string): Promise<ResolvedForgeProvider>;
    /** Open the issues list page for the resolved forge provider. */
    openIssues(cwd: string, query?: string, state?: string): Promise<string | undefined>;
    /** Open the pull requests list page for the resolved forge provider. */
    openPRs(cwd: string, query?: string, state?: string): Promise<string | undefined>;
    /** Open the commits page for the resolved forge provider. */
    openCommits(cwd: string, branch?: string): Promise<string | undefined>;
    /** Open a single issue in the system browser via the resolved forge provider. */
    openIssue(
      payload: { cwd: string; issueNumber: number } & IssueLinkTarget
    ): Promise<string | undefined>;
    /** Resolve the canonical URL for a single issue via the resolved forge provider. */
    getIssueUrl(payload: { cwd: string; issueNumber: number } & IssueLinkTarget): Promise<string>;
    /**
     * Open the repository's home page via the resolved forge provider. Rejects
     * when the provider doesn't implement the optional `buildRepoUrl`.
     */
    openRepo(payload: { cwd: string }): Promise<string | undefined>;
    /**
     * Resolve the repository's home page URL via the resolved forge provider,
     * or `null` when the provider doesn't implement the optional `buildRepoUrl`.
     */
    getRepoUrl(payload: { cwd: string }): Promise<string | null>;
    /**
     * What the "No PR" chip can offer for a branch: the forge's new pull
     * request page, the fact that the branch isn't pushed, or nothing.
     */
    getNewPRLink(payload: ForgeNewPRLinkRequest): Promise<ForgeNewPRLink>;
    /**
     * What a registered forge provider calls a pull request ("merge-request"
     * on GitLab), or `null` when that provider can't be used.
     */
    getPullRequestTerm(payload: { providerId: string }): Promise<ForgePullRequestTerm | null>;
    /**
     * Assign an issue to a user via the resolved forge provider, returning the
     * issue's resulting assignee list. Forges may silently drop an assignee the
     * account can't take, so the returned list is what actually landed.
     */
    assignIssue(payload: {
      cwd: string;
      issueNumber: number;
      username: string;
    }): Promise<ForgeUser[]>;
    /**
     * Unassign a user from an issue via the resolved forge provider, returning
     * the issue's resulting assignee list.
     */
    unassignIssue(payload: {
      cwd: string;
      issueNumber: number;
      username: string;
    }): Promise<ForgeUser[]>;
    /** Create a new issue via the resolved forge provider, returning the created issue. */
    createIssue(payload: { cwd: string; input: CreateIssueInput }): Promise<Issue>;
    /** Close an open issue via the resolved forge provider, returning the updated issue. */
    closeIssue(payload: {
      cwd: string;
      issueNumber: number;
      stateReason?: IssueCloseReason;
    }): Promise<Issue>;
    /** Reopen a closed issue via the resolved forge provider, returning the updated issue. */
    reopenIssue(payload: { cwd: string; issueNumber: number }): Promise<Issue>;
    /** Edit an issue's title and/or body via the resolved forge provider, returning the updated issue. */
    editIssue(payload: { cwd: string; issueNumber: number; input: EditIssueInput }): Promise<Issue>;
    /** Add a comment to an issue via the resolved forge provider, returning the created comment. */
    addIssueComment(payload: {
      cwd: string;
      issueNumber: number;
      body: string;
    }): Promise<IssueComment>;
    /** Add a label (by name) to an issue, returning the issue's full label set. */
    addIssueLabel(payload: {
      cwd: string;
      issueNumber: number;
      label: string;
    }): Promise<ForgeLabel[]>;
    /** Remove a label (by name) from an issue, returning the issue's remaining label set. */
    removeIssueLabel(payload: {
      cwd: string;
      issueNumber: number;
      label: string;
    }): Promise<ForgeLabel[]>;
    /**
     * Approve a pull request via the resolved provider's `reviews` capability,
     * returning the created review. `body` is an optional approval comment.
     * Rejects when the provider lacks the capability or the forge refuses
     * (e.g. approving your own PR).
     */
    approvePR(payload: {
      cwd: string;
      prNumber: number;
      body?: string;
    }): Promise<PullRequestReview>;
    /**
     * Submit a request-changes review on a pull request via the resolved
     * provider's `reviews` capability, returning the created review. `body` is
     * required — it explains what needs to change.
     */
    requestChanges(payload: {
      cwd: string;
      prNumber: number;
      body: string;
    }): Promise<PullRequestReview>;
    /**
     * Dismiss a submitted review on a pull request via the resolved provider's
     * `reviews` capability, returning the dismissed review. `reviewId`
     * identifies the review (obtained from a prior review-thread lookup);
     * `message` explains the dismissal.
     */
    dismissReview(payload: {
      cwd: string;
      prNumber: number;
      reviewId: number;
      message: string;
    }): Promise<PullRequestReview>;
    /**
     * Request reviewers on a pull request via the resolved provider's `reviews`
     * capability, returning the PR's resulting reviewer requests. `users` are
     * account logins; `teams` are team identifiers (GitHub team slugs). At
     * least one must be non-empty.
     */
    requestReviewers(payload: {
      cwd: string;
      prNumber: number;
      users?: string[];
      teams?: string[];
    }): Promise<RequestReviewersResult>;
    /**
     * Validate a token against a specific forge provider, identified by its
     * canonical `{pluginId}.{contributionId}` id. The Test button in the
     * Code Forge settings surfaces a single provider at a time and passes
     * that provider's id directly — there is no implicit default fallback,
     * so a token entered in the GitHub tab can never be validated against
     * a non-GitHub forge (issue #9985).
     */
    validateToken(payload: { providerId: string; token: string }): Promise<AuthValidation>;
    /**
     * Validate and persist credentials for a specific forge provider, keyed
     * by its canonical `{pluginId}.{contributionId}` id. `credentials` is a
     * map of the provider's declared `credentialFields` ids to entered
     * values. The primary field is validated via the provider impl; on
     * success the full record is persisted and synced to the workspace host.
     * Returns the validation result — credentials are persisted only when
     * `valid` is `true`.
     */
    setCredential(providerId: string, credentials: Record<string, string>): Promise<AuthValidation>;
    /**
     * Report whether credentials are stored for the given forge provider id.
     * `fingerprint` is a one-way identity of the stored record, present only
     * when one is stored; it changes whenever the credential is replaced.
     */
    getCredentialStatus(
      providerId: string
    ): Promise<{ hasCredential: boolean; fingerprint?: string }>;
    /** Clear stored credentials for the given forge provider id. */
    clearCredential(providerId: string): Promise<void>;
    /**
     * List issues for the resolved forge provider. Provider-agnostic — returns
     * normalized {@link Issue} rows, not GitHub-shaped types. Listing filters
     * go through `opts`, never client-side across pages.
     */
    listIssues(payload: { cwd: string; opts?: ListOptions }): Promise<Page<Issue>>;
    /** List pull/merge requests for the resolved forge provider. */
    listPRs(payload: { cwd: string; opts?: ListOptions }): Promise<Page<PR>>;
    /** Fetch a single normalized issue, or `null` when it doesn't exist. */
    getIssue(payload: { cwd: string; issueNumber: number }): Promise<Issue | null>;
    /** Fetch a single normalized PR, or `null` when it doesn't exist. */
    /** `fresh` reads past the provider's response cache, for a confirm about to act on it. */
    getPR(payload: { cwd: string; prNumber: number; fresh?: boolean }): Promise<PR | null>;
    /**
     * Fetch the roll-up CI status for one PR, or `null` when the PR doesn't
     * exist. The provider's transport fields (`rawData`, `freshnessToken`,
     * `notModified`) are stripped at the handler — see
     * {@link import("./forge.js").ForgeCIStatusSummary}.
     */
    getCIStatus(payload: {
      cwd: string;
      prNumber: number;
    }): Promise<import("./forge.js").ForgeCIStatusSummary | null>;
    /** Fetch the normalized repository metadata roll-up. */
    getRepoMetadata(payload: {
      cwd: string;
    }): Promise<import("./forge.js").ForgeRepoMetadataPayload>;
    /**
     * Resolve the active forge provider's current authenticated viewer for a
     * project, used by the renderer to drive provider-agnostic "assign issue
     * to me" flows. Returns `null` when the provider doesn't carry a viewer
     * concept, has no credentials, or the user is signed out — callers treat
     * that as "skip self-assignment", not an error.
     */
    getCurrentUser(payload: { cwd: string }): Promise<ForgeUser | null>;
    /**
     * Provider-keyed rate-limit state push. Every forge provider (GitHub
     * included) flows through this channel tagged with its canonical
     * `providerId`; consumers filter to the provider they care about.
     */
    onRateLimitChanged(
      callback: (data: import("./forge.js").ForgeRateLimitChangedPayload) => void
    ): () => void;
    /**
     * Provider-keyed token-health state push. Forward-compat — no provider
     * implementation emits this yet; GitHub token health still flows over
     * `github.onTokenHealthChanged`.
     */
    onTokenHealthChanged(
      callback: (data: import("./forge.js").ForgeTokenHealthChangedPayload) => void
    ): () => void;
    /**
     * The project's git remote table changed (#11155) — e.g. `git remote add
     * origin` in an already-open project. Signal-only: re-resolve the provider
     * for `projectId` via `resolveProvider`, which is where the precedence
     * chain (per-project override → global default → hostname match) lives.
     */
    onRemoteChanged(callback: (payload: { projectId: string }) => void): () => void;
    /**
     * Classify a `git push` failure via the resolved forge provider. Returns
     * the provider's canonical `{pluginId}.{contributionId}` id (for routing
     * the push-error banner's settings CTA) plus the provider's classification
     * (a stable error code, or `null` when the provider doesn't recognize the
     * stderr). Resolves to `null` when no forge provider can be resolved for
     * `cwd`.
     */
    classifyPushError(payload: {
      cwd: string;
      stderr: string;
    }): Promise<{ providerId: string; classification: PushErrorClassification | null } | null>;
    /**
     * Provider-agnostic repository stats roll-up (toolbar counts badge).
     * Blends the host-computed local commit count with the resolved
     * provider's forge counts. Throws when the provider doesn't implement
     * the `repoStats` capability.
     */
    getRepoStats(payload: { cwd: string; bypassCache?: boolean }): Promise<ForgeRepositoryStats>;
    /**
     * Disk-persisted first page for cold-start toolbar hydration. `null`
     * when the provider has no cache, doesn't implement the capability, or
     * no provider resolves for `cwd` — never throws.
     */
    getFirstPageCache(payload: { cwd: string }): Promise<ForgeFirstPageCachePayload | null>;
    /**
     * The repository origin (`forge-host/owner/repo`) behind both toolbar
     * counts, without polling the forge, so a view can find its Shell's shared
     * record before its first poll answers (#15546). `null` when no provider
     * resolves or an issues provider splits the issue count off — never throws.
     */
    getRepoKey(payload: { cwd: string }): Promise<string | null>;
    /**
     * Project-health roll-up for the project pulse card. Errors surface in
     * the returned payload's `error` field, never as a rejection.
     */
    getProjectHealth(payload: {
      cwd: string;
      bypassCache?: boolean;
    }): Promise<ForgeProjectHealthPayload>;
    /** Hover-tooltip projection of an issue. Best-effort — `null` on any failure. */
    getIssueTooltip(
      payload: {
        cwd: string;
        issueNumber: number;
      } & IssueLinkTarget
    ): Promise<import("../forge.js").IssueTooltipData | null>;
    /** Hover-tooltip projection of a PR. Best-effort — `null` on any failure. */
    getPRTooltip(payload: {
      cwd: string;
      prNumber: number;
    }): Promise<import("../forge.js").PRTooltipData | null>;
    /**
     * Batch-fetch issues by number via the provider's `batchLookups`
     * capability. Returns the found issues in input order; numbers that
     * don't resolve are omitted. `[]` when the capability is absent.
     */
    getIssuesByNumbers(payload: { cwd: string; numbers: number[] }): Promise<Issue[]>;
    /**
     * Batch-fetch PRs by number, one entry per requested number in the
     * requested order, each carrying its own outcome.
     *
     * Unlike {@link getIssuesByNumbers} above, this does NOT silently omit
     * numbers that failed to resolve: `not_found` (the forge answered "no such
     * PR") and `unresolved` (nothing was learned — failed chunk, rate limit,
     * or an unsupported provider) are distinct, and a caller acting on the
     * second as though it were the first closes work that exists. Duplicates
     * collapse to their first occurrence.
     */
    getPRsByNumbers(payload: { cwd: string; numbers: number[] }): Promise<PRLookupResult[]>;
    /**
     * What each bare `#N` names in the code forge's repository, issue or pull
     * request, one entry per distinct number (the first 50). `null` when
     * nothing can be looked up for this cwd: no remote, no provider, no stored
     * credential, or a provider without the lookup.
     */
    getReferencesByNumbers(payload: {
      cwd: string;
      numbers: number[];
    }): Promise<ForgeReferenceLookupResult[] | null>;
    /**
     * Opaque review threads for a PR via the provider's `reviews`
     * capability. `[]` when the capability is absent. Note this is the
     * normalized contract shape ({@link ReviewThread}[]), not the legacy
     * `github.getPRReviewThreads` per-path count record.
     */
    getPRReviewThreads(payload: { cwd: string; prNumber: number }): Promise<ReviewThread[]>;
    /**
     * One page of an issue's comment thread, oldest-first, via the provider's
     * `issueComments` capability. Rejects when the provider lacks the
     * capability or the issue doesn't exist, so an empty page always means
     * "nobody has commented" and never "couldn't look".
     */
    listIssueComments(payload: {
      cwd: string;
      issueNumber: number;
      opts?: ListOptions;
    }): Promise<Page<IssueComment>>;
    /**
     * Every CI check on a PR — name, state, and log link — via the provider's
     * `checks` capability, for answering "which check failed?" where
     * {@link forge.getCIStatus} answers only "is it green?". Rejects when the
     * provider lacks the capability, so an empty list always means "this PR has
     * no checks" and never "couldn't look". `null` means no such PR.
     */
    getChecks(payload: {
      cwd: string;
      prNumber: number;
    }): Promise<{ checks: import("./forge.js").ForgeCheckRun[] } | null>;
    /**
     * Where a branch or pull request is deployed, from the deployments the
     * forge recorded, newest first. Asks the forge only when called. Empty when
     * nothing is deployed or the provider can't report deployments; `null`
     * when the branch or PR doesn't exist on the forge.
     */
    getDeployments(payload: {
      cwd: string;
      target: import("../forge.js").DeploymentTarget;
    }): Promise<{ deployments: import("./forge.js").ForgeDeployment[] } | null>;
    /** Resolve a commit-author email to an avatar URL. Best-effort — `null` on any failure. */
    resolveAuthorAvatar(payload: { cwd: string; email: string }): Promise<string | null>;
    /**
     * Replay the current token-health state for a provider (canonical
     * `{pluginId}.{contributionId}` id) so late-mounting windows can render
     * the banner without waiting for the next push. `null` when the provider
     * isn't activated or doesn't implement `healthEvents`.
     */
    getTokenHealth(payload: { providerId: string }): Promise<ForgeTokenHealthState | null>;
    /** Detailed per-bucket rate-limit snapshot for diagnostics UI; `null` when not inspectable. */
    getRateLimitDetails(payload: { cwd: string }): Promise<RateLimitDetails | null>;
    /** Open a single PR in the system browser via the resolved forge provider. */
    openPR(payload: { cwd: string; prNumber: number }): Promise<string | undefined>;
    /** Open a new pull request from `head` into `base` via the resolved forge provider. */
    createPR(payload: {
      cwd: string;
      head: string;
      base: string;
      title: string;
      body?: string;
      draft?: boolean;
    }): Promise<PR>;
    /** Close an open pull request without merging, returning the updated PR. */
    closePR(payload: { cwd: string; prNumber: number }): Promise<PR>;
    /** Reopen a previously closed pull request, returning the updated PR. */
    reopenPR(payload: { cwd: string; prNumber: number }): Promise<PR>;
    /**
     * Merge a pull request with the optional strategy/commit overrides,
     * returning the merge acknowledgement. Irreversible.
     */
    mergePR(payload: {
      cwd: string;
      prNumber: number;
      mergeMethod?: "merge" | "squash" | "rebase";
      commitTitle?: string;
      commitMessage?: string;
      /** Head commit the caller reviewed; the forge refuses the merge if it moved. */
      expectedHeadSha?: string;
      /** Base branch the caller previewed; refused if the PR was retargeted. */
      expectedBaseRef?: string;
    }): Promise<MergePRResult>;
    /**
     * Ask the forge to merge a pull request once its requirements pass, pinned
     * to the reviewed head. Never merges immediately: a PR that can already
     * merge comes back `already-mergeable`.
     */
    enableAutoMerge(payload: {
      cwd: string;
      prNumber: number;
      mergeMethod?: "merge" | "squash" | "rebase";
      expectedHeadSha: string;
      expectedBaseRef?: string;
    }): Promise<import("../forge.js").EnableAutoMergeResult>;
    /** Cancel a pull request's pending auto-merge, or take it out of the merge queue. */
    disableAutoMerge(payload: {
      cwd: string;
      prNumber: number;
    }): Promise<import("../forge.js").DisableAutoMergeResult>;
    /** Convert an open pull request to a draft, returning its resulting draft state. */
    convertPRToDraft(payload: { cwd: string; prNumber: number }): Promise<PRDraftStateResult>;
    /** Mark a draft pull request ready for review, returning its resulting draft state. */
    markPRReadyForReview(payload: { cwd: string; prNumber: number }): Promise<PRDraftStateResult>;
    /** Post a comment on a pull request, returning the created comment. */
    commentOnPR(payload: { cwd: string; prNumber: number; body: string }): Promise<IssueComment>;
    /** Edit a pull request's title and/or body via the resolved forge provider. */
    editPR(payload: { cwd: string; prNumber: number; title?: string; body?: string }): Promise<PR>;
    /** Provider-keyed stats + first-page push after a fresh network poll. */
    onRepoStatsAndPageUpdated(callback: (data: ForgeRepoStatsAndPagePayload) => void): () => void;
    /** Provider-keyed count-only stats push (cheap background poll path). */
    onRepoCountsUpdated(callback: (data: ForgeRepoCountsUpdatedPayload) => void): () => void;
    /** Branch→PR detection push from the worktree monitor. */
    onPRDetected(callback: (data: PRDetectedPayload) => void): () => void;
    /** PR association cleared for a worktree. */
    onPRCleared(callback: (data: PRClearedPayload) => void): () => void;
    /** Branch→issue detection push from the worktree monitor. */
    onIssueDetected(callback: (data: IssueDetectedPayload) => void): () => void;
    /** The forge confirmed an associated issue doesn't exist on the repo. */
    onIssueNotFound(callback: (data: IssueNotFoundPayload) => void): () => void;
  };
  // forgeAudit comes from GeneratedElectronAPI
  // start, stop and flushParagraph come from GeneratedElectronAPI. Each takes
  // the session id the renderer minted before its start path first awaited;
  // main ignores audio, stop and flush carrying an id that isn't the live
  // session's, and every event carries the id of the session it belongs to.
  // start's optional `terminalId` names the terminal being dictated into;
  // keyterms come from it alone. getLiveSession, stopLive, revealLive and
  // setPausedLive come from there too: they let a view that doesn't own the
  // live session see it, stop it, pause it, and go to it. publishDetails is the
  // owner reporting what those views show of it.
  voiceInput: GeneratedElectronAPI["voiceInput"] & {
    getSettings(): Promise<VoiceInputSettings>;
    setSettings(settings: VoiceInputSettingsPatch): Promise<void>;
    sendAudioChunk(sessionId: string, chunk: ArrayBuffer): void;
    onTranscriptionDelta(
      callback: (payload: {
        sessionId: string;
        text: string;
        itemId?: string;
        replace?: boolean;
      }) => void
    ): () => void;
    onTranscriptionComplete(
      callback: (payload: {
        sessionId: string;
        text: string;
        willCorrect: boolean;
        /** The words as transcribed, when heard-as rules rewrote them into `text`. */
        heard?: string;
        itemId?: string;
        transcriptId?: string;
        send?: boolean;
        commandText?: string;
        /** Spans of `text` the recogniser was unsure of. */
        uncertain?: Array<{ from: number; to: number }>;
        /** Spans of `heard` the recogniser was unsure of. */
        heardUncertain?: Array<{ from: number; to: number }>;
        /** Spans of `commandText` the recogniser was unsure of. */
        commandUncertain?: Array<{ from: number; to: number }>;
        /**
         * Where the speaker paused in `text`, each straight after a word. With no
         * words, `[0]` marks a pause after the words that landed before it.
         */
        pauses?: number[];
        /** Where the speaker paused in `heard`. */
        heardPauses?: number[];
        /** Where the speaker paused in `commandText`. */
        commandPauses?: number[];
      }) => void
    ): () => void;
    onParagraphBoundary(
      callback: (payload: { sessionId: string; rawText: string | null }) => void
    ): () => void;
    onError(callback: (payload: { sessionId: string; error: VoiceInputError }) => void): () => void;
    onStatus(
      callback: (payload: { sessionId: string; status: VoiceInputStatus }) => void
    ): () => void;
    /** Fires once per session when main ends it, with why and main's counts for its summary. */
    onSessionEnded(
      callback: (payload: {
        sessionId: string;
        reason: VoiceSessionEndReason;
        report: VoiceSessionReport;
      }) => void
    ): () => void;
    /**
     * The session live in another view, or none, whenever it changes. A view
     * that owns the live session is told none. `getLiveSession()` pulls the
     * same snapshot; the larger `revision` wins.
     */
    onLiveSession(callback: (update: VoiceLiveSessionUpdate) => void): () => void;
    /**
     * To the owner, when another view's dictation key, or a page's, asked it to
     * stop; `returnToTarget` when its target pane should take the keyboard back.
     */
    onStopRequested(callback: (payload: VoiceStopRequest) => void): () => void;
    /**
     * When another view's indicator asked to be taken to the live session: the
     * owner focuses its target, and the view on screen in the owner's window
     * goes to `workspaceId` on `hostId`.
     */
    onRevealRequested(callback: (payload: VoiceRevealRequest) => void): () => void;
    /**
     * The live session's input level, while this view is on screen and another
     * owns the session: one per audio chunk main hears, never to a cached view.
     */
    onLiveLevel(callback: (payload: VoiceLiveLevel) => void): () => void;
    /** Every change to the on-device model's status, a download's progress included. */
    onLocalModelStatus(callback: (status: LocalSpeechModelStatus) => void): () => void;
    /** To the owner, when another view's control panel paused or resumed it. */
    onPauseRequested(callback: (payload: VoicePauseRequest) => void): () => void;
    /**
     * To the owner, once main has read the project vocabulary a session runs
     * with, so its heard-as reruns use the project's rules too.
     */
    onSessionVocabulary(callback: (payload: VoiceSessionVocabulary) => void): () => void;
    checkMicPermission(): Promise<MicPermissionStatus>;
    /**
     * Native permission preflight. Resolves to whether the renderer may proceed
     * to getUserMedia — NOT to whether the OS granted access. Only macOS can
     * answer authoritatively (a `false` there is a real denial); Windows and
     * Linux have no main-process request API and always resolve `true`, because
     * getUserMedia is the real gate on those platforms.
     */
    requestMicPermission(): Promise<boolean>;
    /**
     * Opens the OS microphone settings (on Linux, the desktop's sound settings).
     * Resolves false when no settings app could be opened.
     */
    openMicSettings(): Promise<boolean>;
    validateApiKey(apiKey: string): Promise<{ valid: boolean; error?: string }>;
    /** Run a whole-passage AI cleanup pass over the dictated text after recording stops. */
    correct(request: {
      rawText: string;
      recentContext?: string[];
      /** The draft after the passage, bounded: context cleanup never rewrites, sent to OpenAI and never logged. */
      followingText?: string;
      /** The prompts last sent to `terminalId`, oldest first, bounded: sent to OpenAI with the passage, never logged. */
      recentPrompts?: string[];
      /** The panel the passage was dictated into: it picks the project vocabulary and the agent's commands. */
      terminalId?: string;
      /** Nothing but whitespace comes before the passage in the draft. */
      startsPrompt?: boolean;
      /** The command or skill the whole draft opens with, as typed: cleanup is told what it takes as arguments. */
      openingCommandToken?: string;
      /** The dictation the passage came from: its context was read while it ran. */
      sessionId?: string;
      /** Dictated into a terminal outside the asking view: cleaned up without its project's vocabulary. */
      outsideView?: true;
      /** Streams the reply: its text so far arrives through `onCorrectionProgress` under this id. */
      streamId?: string;
    }): Promise<{
      action: "no_change" | "replace";
      correctedText: string;
      failed?: true;
      /** Why the passage came back as it did: a code, never text. */
      verdict?: VoiceCorrectionVerdict;
      timing?: VoiceCorrectionTiming;
      /** A streamed reply that came back whole; a retried request's stall left out. */
      pace?: VoiceCorrectionPace;
      /** What became of a pause's prefetch of the passage; only for a passage with a session. */
      prefetch?: VoicePrefetchMatch;
      /** A failure that will recur, on the one reply of its outage that should say so. */
      cleanupFailure?: VoiceCleanupFailure;
    }>;
    /** A streaming correction's text so far, cut at a word boundary; only ever grows. */
    onCorrectionProgress(
      callback: (payload: { streamId: string; text: string }) => void
    ): () => void;
    onFileTokenResolved(
      callback: (payload: {
        sessionId: string;
        transcriptId: string;
        references: Array<{ description: string; path: string | null; failed?: true }>;
      }) => void
    ): () => void;
  };
  // Invoke methods come from GeneratedElectronAPI; the rest are
  // renderer-only event subscriptions.
  mcpServer: GeneratedElectronAPI["mcpServer"] & {
    /** Subscribe to runtime-state transitions. */
    onRuntimeStateChanged(
      callback: (snapshot: import("./mcpServer.js").McpRuntimeSnapshot) => void
    ): () => void;
    /**
     * Subscribe to tier-not-permitted pushes for the pinned help-session in
     * this WebContents. The callback fires when a tool call is denied because
     * the session tier doesn't permit it.
     */
    onTierNotPermitted(
      callback: (payload: {
        sessionId: string;
        toolId: string;
        tier: string;
        targetTier: HelpAssistantTier | null;
      }) => void
    ): () => void;
    /**
     * Subscribe to grant lifecycle events (`issued`, `expired`, `revoked`)
     * for the pinned help-session in this WebContents. Targeted send —
     * grant state is session-scoped (#8442).
     */
    onGrantLifecycle(
      callback: (payload: import("./mcpServer.js").McpGrantLifecyclePayload) => void
    ): () => void;
    /**
     * Subscribe to session-revoked pushes for the pinned help-session in this
     * WebContents. Fires when the abuse policy revokes the session after the
     * denial threshold is exceeded so the renderer can explain why it ended
     * and offer a new-session recovery action (#10017).
     */
    onSessionRevoked(
      callback: (payload: { sessionId: string; denialKind: string }) => void
    ): () => void;
    /**
     * Subscribe to live tool-call-started pushes for the pinned help-session
     * in this WebContents. Drives the Assistant panel's activity strip (#9759).
     */
    onToolCallStarted(
      callback: (payload: import("./mcpServer.js").McpToolCallStartedPayload) => void
    ): () => void;
    /**
     * Subscribe to live tool-call-settled pushes that match a prior
     * `onToolCallStarted` for this WebContents' pinned help-session (#9759).
     */
    onToolCallSettled(
      callback: (payload: import("./mcpServer.js").McpToolCallSettledPayload) => void
    ): () => void;
    /**
     * Subscribe to `help.displayImage` pushes for the pinned help-session in
     * this WebContents. Each push carries a validated daintree.org image URL
     * and its session-assigned figure number for inline rendering (#9828).
     */
    onDisplayImage(
      callback: (payload: import("./mcpServer.js").McpHelpDisplayImagePayload) => void
    ): () => void;
    /**
     * Subscribe to turn-outcome alerts (`agent-stuck` / `reasoning-loop`) for
     * the pinned help-session in this WebContents. Drives the Assistant
     * footer's ambient outcome pip (#10018). Targeted send — never broadcast.
     */
    onTurnOutcomeAlert(
      callback: (payload: import("./mcpServer.js").McpTurnOutcomeAlertPayload) => void
    ): () => void;
  };
  // All help methods (incl. reportPanelOpen + peekPendingHibernation, which
  // surfaces `panelWasOpen` for cold switch-back auto-resume) come from
  // GeneratedElectronAPI (#10815).
  help: GeneratedElectronAPI["help"] & {
    /** The global assistant changed: its run, its readers or who holds its input (#14454). */
    onGlobalAssistantChanged(
      callback: (state: import("./help.js").GlobalAssistantView) => void
    ): () => void;
    /** A stopped lane's kept conversation was forgotten on purpose (#18358). */
    onKeptConversationForgotten(
      callback: (lane: {
        projectId: string;
        slot: number;
        agentId: string;
        agentSessionId: string;
      }) => void
    ): () => void;
  };
  // helpAssistant's invoke methods are generated; the persona push is hand-wired.
  helpAssistant: GeneratedElectronAPI["helpAssistant"] & {
    /** Every assistant persona as stored, after any write from any view (#16213). */
    onIdentitiesChanged(
      callback: (identities: import("../displayIdentity.js").AssistantIdentities) => void
    ): () => void;
  };
  mcpBridge: {
    /** Listen for manifest requests from main process */
    onGetManifestRequest(callback: (requestId: string) => void): () => void;
    /** Send action manifest to main process */
    sendGetManifestResponse(
      requestId: string,
      manifest: import("../actions.js").ActionManifestEntry[]
    ): void;
    /** Listen for action dispatch requests from main process */
    onDispatchActionRequest(
      callback: (payload: {
        requestId: string;
        actionId: string;
        args?: unknown;
        confirmed?: boolean;
        /**
         * Provision-time `ActionContext` snapshot bound to pinned
         * help-session dispatch (#8317). Undefined for unpinned
         * external/api-key dispatch, which keeps live renderer context.
         */
        context?: ActionContext;
        /**
         * Display-only requesting-bearer identity for the confirm dialog
         * (#9157). Present only for unpinned external/api-key dispatch;
         * absent for pinned help-session dispatch so the dialog stays
         * provenance-free.
         */
        callerInfo?: import("./mcpServer.js").McpBearerIdentity;
        /**
         * How the dispatching session authenticated (#11808), resolved in main
         * from the session store — never sent by the client. Lets the renderer
         * stamp a spawn it creates as assistant-launched rather than lumping
         * every MCP-borne spawn under one origin.
         *
         * Optional because nothing type-checks the `webContents.send` side of
         * this channel: main always sends it, but the renderer cannot prove
         * that, so the consumer treats an absent value as `external` rather
         * than trusting the declaration. That fallback is the real guarantee.
         */
        sessionOrigin?: import("./mcpServer.js").McpSessionOrigin;
        /**
         * Offer "Allow for this session" in any dialog this dispatch raises
         * (#12692). Set by main only for an agent pane.
         */
        offerSessionApproval?: boolean;
        /**
         * Ask the user about this call and report the decision without
         * dispatching it (#12692): an agent pane calling above its tier.
         */
        approvalOnly?: boolean;
        /**
         * Why an `approvalOnly` request asks (#12881). Absent reads as
         * `above-tier`.
         */
        approvalReason?: import("./mcpServer.js").McpApprovalReason;
        /**
         * Another machine's own preview of an `approvalOnly` call it runs
         * itself (#13501), shown as given in place of one this view builds.
         */
        hostPreview?: import("./mcpServer.js").McpHostPreview;
        /**
         * What pre-authorized a `confirmed` dispatch, set only by main. Only
         * `skip-preference` also waives the typed-name gate on a force delete
         * (#12874); anything else keeps it.
         */
        authorization?: import("./mcpServer.js").McpDispatchAuthorization;
        /**
         * Which of this machine's panes or Assistant tabs sent the call
         * (#14992), set only by main, so the dialog can name it.
         */
        requester?: import("./mcpServer.js").McpRequester;
        /**
         * "Don't ask again for this kind of action" (#16752), set only by main
         * on a local send for its own assistant's call. Display only.
         */
        delegationOffer?: import("./mcpServer.js").McpDelegationOffer;
        /**
         * Main's deadline for the call as it stood when sent, epoch ms on
         * this machine's clock (#15648), set only by main. A confirm the view
         * reports moves it; until then, nothing may start after it.
         */
        dispatchDeadlineAt?: number;
        /**
         * Main's own `actions.list` walk (#17036), set only by main on a local
         * send, so the view answers with one large page.
         */
        actionsListWalk?: boolean;
        /**
         * When this unconfirmed dispatch may run unasked (#17917), set only
         * by main; the view settles it from the pane's own state.
         */
        confirmationCondition?: import("./mcpServer.js").McpConfirmationCondition;
        /**
         * This machine's global Assistant made the call, through `host.call`
         * into this project (#18153), set only by main on a local send. An
         * action's handler is told so; it grants nothing.
         */
        callerOrigin?: "global-assistant";
        /** The calling session's opaque name (#18528), for who terminal input is reported as; set only by main. */
        inputPrincipal?: string;
      }) => void
    ): () => void;
    /** Send action dispatch result to main process */
    sendDispatchActionResponse(payload: {
      requestId: string;
      result: import("../actions.js").ActionDispatchResult;
      confirmationDecision?: import("./mcpServer.js").McpConfirmationDecision;
      /**
       * Present only when the approver chose to keep allowing the tool
       * (#12692), or to stop asking about this kind of action (#16752).
       */
      approvalScope?: import("./mcpServer.js").McpApprovalScope;
      /**
       * A request's `confirmationCondition` held and it ran unasked (#17917).
       * Main believes it only for a request it sent one with.
       */
      authorization?: "skip-preference";
    }): void;
  };
  pluginBridge: {
    /**
     * Listen for plugin-sourced action dispatch requests from the main process.
     * Unlike {@link mcpBridge.onDispatchActionRequest} there is no `confirmed`,
     * `context`, or `callerInfo`: plugins cannot bypass confirm-gating and don't
     * override the action context. `pluginId` is the calling plugin, set by main
     * from the plugin host, never by the plugin.
     */
    onDispatchActionRequest(
      callback: (payload: {
        requestId: string;
        actionId: string;
        args?: unknown;
        pluginId?: string;
        /** Main's consent for an `agent.launch` on one preset (#16324). */
        approvedPresetLaunch?: import("../../utils/agentPresetLaunchConsent.js").HostApprovedPluginPresetLaunch;
      }) => void
    ): () => void;
    /** Send the plugin action dispatch result back to the main process. */
    sendDispatchActionResponse(payload: {
      requestId: string;
      result: import("../actions.js").ActionDispatchResult;
    }): void;
    /**
     * Listen for plugin built-in action-catalog requests from the main process (a
     * plugin calling `host.actions.list()`, #10561). Reply with
     * {@link sendActionsListResponse}, correlated by `requestId`.
     */
    onActionsListRequest(callback: (payload: { requestId: string }) => void): () => void;
    /** Send the projected built-in action catalog back to the main process. */
    sendActionsListResponse(payload: {
      requestId: string;
      entries: import("../actions.js").PluginActionManifestEntry[];
    }): void;
    /**
     * Listen for plugin single-action lookup requests from the main process (a
     * plugin calling `host.actions.get(id)` / `host.actions.canDispatch(id)`,
     * #10561). Reply with {@link sendActionsGetResponse}, correlated by `requestId`.
     */
    onActionsGetRequest(
      callback: (payload: { requestId: string; actionId: string }) => void
    ): () => void;
    /** Send the single projected action entry (or null) back to the main process. */
    sendActionsGetResponse(payload: {
      requestId: string;
      entry: import("../actions.js").PluginActionManifestEntry | null;
    }): void;
    /**
     * Listen for agent-pane listing requests from the main process (a plugin
     * calling `host.agents.list()`). Reply with {@link sendAgentsListResponse},
     * correlated by `requestId`.
     */
    onAgentsListRequest(callback: (payload: { requestId: string }) => void): () => void;
    /** Send this view's agent panes back to the main process. */
    sendAgentsListResponse(payload: {
      requestId: string;
      agents: import("../plugin.js").PluginAgentPaneObservation[];
    }): void;
    /**
     * Listen for imperative plugin UI-prompt requests from the main process (a
     * plugin calling `host.showQuickPick`/`showInputBox`/`showConfirm`, #10522).
     * Reply with {@link sendUiPromptResponse}, correlated by `promptId`.
     */
    onUiPromptRequest(
      callback: (payload: import("../pluginUiPrompt.js").PluginUiPromptRequest) => void
    ): () => void;
    /** Send the user's answer to a plugin UI prompt back to the main process. */
    sendUiPromptResponse(payload: import("../pluginUiPrompt.js").PluginUiPromptResponse): void;
    /**
     * Listen for cancel signals (plugin unloaded mid-prompt): dismiss the open
     * dialog and resolve the queued promise with the dismiss value.
     */
    onUiPromptCancel(
      callback: (payload: import("../pluginUiPrompt.js").PluginUiPromptCancel) => void
    ): () => void;
    /**
     * Listen for plugin backend requests to reload one of its panels' views
     * (`host.reloadPanel`, #12610). Reply with {@link sendPanelReloadResponse},
     * correlated by `requestId`.
     */
    onPanelReloadRequest(
      callback: (payload: import("../pluginPanelReload.js").PluginPanelReloadRequest) => void
    ): () => void;
    /** Acknowledge (or refuse) a plugin panel reload request. */
    sendPanelReloadResponse(
      payload: import("../pluginPanelReload.js").PluginPanelReloadResponse
    ): void;
  };
  // list / toolbarButtons / validateActionIds / get|register|
  // unregisterAction / getPanelKinds / getForgeProviders / getDecorations
  // come from GeneratedElectronAPI; invoke + on are variadic plugin RPC
  // helpers that aren't expressible through IpcInvokeMap, and the on*
  // entries are renderer-only subscriptions.
  plugin: GeneratedElectronAPI["plugin"] & {
    invoke(pluginId: string, channel: string, ...args: unknown[]): Promise<unknown>;
    /**
     * Subscribe to broadcast pushes for `(pluginId, channel)` — every
     * `host.postToPanel(channel, payload)` (no panelId) and
     * `host.broadcastToRenderer` push. Returns a cleanup. Per-instance pushes
     * (`postToPanel(channel, payload, panelId)`) are delivered via {@link onPanel}.
     */
    on(pluginId: string, channel: string, callback: (payload: unknown) => void): () => void;
    /**
     * Subscribe to per-instance pushes for `(pluginId, channel)` targeted at a
     * single `panelId` via `host.postToPanel(channel, payload, panelId)` (#10618),
     * so sibling instances of the same panel kind don't receive each other's
     * pushes. Broadcast pushes (no panelId) are NOT delivered here — use
     * {@link on} for those. Returns a cleanup.
     */
    onPanel(
      pluginId: string,
      channel: string,
      panelId: string,
      callback: (payload: unknown) => void
    ): () => void;
    /** Subscribe to plugin-action registry changes. Returns a cleanup. */
    onActionsChanged(
      callback: (payload: { actions: import("../plugin.js").PluginActionDescriptor[] }) => void
    ): () => void;
    /**
     * Subscribe to provenance/installed-set changes (install, uninstall). The
     * callback carries no data — re-pull via {@link list}. Returns a cleanup.
     */
    onProvenanceChanged(callback: (payload: Record<string, never>) => void): () => void;
    /**
     * Subscribe to "this machine's added plugin catalogs changed" (#17434), from
     * any window. Carries no data: re-read through `getCatalogSources` or
     * `browseCatalog`. Returns a cleanup.
     */
    onCatalogSourcesChanged(callback: (payload: Record<string, never>) => void): () => void;
    /**
     * Subscribe to "a plugin's stored settings changed", from the settings form
     * or the plugin's own `host.settings.set`. Carries only the plugin instance
     * key; re-read what depends on it. Returns a cleanup.
     */
    onSettingsChanged(callback: (payload: { pluginId: string }) => void): () => void;
    /**
     * Subscribe to phase/entry progress for installs started with a `jobId`
     * (#11302). Only the window that started the install receives its events;
     * filter by `jobId` anyway, since one window can start several in sequence.
     * Returns a cleanup.
     */
    onInstallProgress(
      callback: (event: import("../plugin.js").PluginInstallProgressEvent) => void
    ): () => void;
    /**
     * Subscribe to background update-check results (#10893). Fires with the
     * batched set of URL-installed plugins that have updates available. Returns
     * a cleanup.
     */
    onBackgroundUpdateAvailable(
      callback: (payload: import("../plugin.js").PluginBackgroundUpdateCheckResult) => void
    ): () => void;
    /**
     * Subscribe to file-decoration invalidations. The callback fires with the
     * changed scope (and optionally the narrowed paths) — it carries no
     * decoration data; re-pull via {@link getDecorations}. Returns a cleanup.
     */
    onDecorationsChanged(
      callback: (payload: { scope: string; paths?: string[] }) => void
    ): () => void;
    /**
     * Subscribe to plugin panel-badge changes (#10585). The callback fires with
     * one plugin's COMPLETE current badge map (`panelId → badge`); an empty map
     * clears that plugin's badges. Returns a cleanup.
     */
    onPanelBadgesChanged(
      callback: (payload: {
        pluginId: string;
        badges: Record<string, import("../plugin.js").PluginPanelBadge>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin-unload badge clears (#10585). Fires with the unloaded
     * plugin's id so the renderer drops all of its panel badges. Returns a cleanup.
     */
    onPanelBadgesCleared(callback: (payload: { pluginId: string }) => void): () => void;
    /**
     * Subscribe to plugin panel activity reports (#13820). The callback fires
     * with one plugin's COMPLETE current map (`panelId → report`); an empty map
     * clears that plugin's reports. Returns a cleanup.
     */
    onPanelActivityChanged(
      callback: (payload: {
        pluginId: string;
        activity: Record<string, import("../plugin.js").PluginPanelActivityReport>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin tasks (#13819). The callback fires with one plugin's
     * COMPLETE current list, oldest first; an empty list clears that plugin's
     * tasks. Returns a cleanup.
     */
    onTasksChanged(
      callback: (payload: {
        pluginId: string;
        tasks: import("../plugin.js").PluginTaskSnapshot[];
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin toolbar-button badges (#13503). The callback fires with
     * one plugin's COMPLETE current map (manifest button id → badge); an empty
     * map clears that plugin's badges, as on unload. Returns a cleanup.
     */
    onToolbarBadgesChanged(
      callback: (payload: {
        pluginId: string;
        badges: Record<string, import("../plugin.js").PluginPanelBadge>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin toolbar-button state (#13785). The callback fires with
     * one plugin's COMPLETE current map (manifest button id → state); an empty
     * map clears that plugin's state, as on unload. Returns a cleanup.
     */
    onToolbarStatesChanged(
      callback: (payload: {
        pluginId: string;
        states: Record<string, import("../plugin.js").PluginToolbarButtonRuntimeState>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin `when`-clause context keys (#13506). The callback fires
     * with one plugin's COMPLETE current map (key → value): empty when it holds
     * no keys, `null` once it unloads. Returns a cleanup.
     */
    onContextKeysChanged(
      callback: (payload: {
        pluginId: string;
        keys: Record<string, import("../plugin.js").PluginContextValue> | null;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin worktree card statuses (#13704). The callback fires
     * with one plugin's COMPLETE map for one project (worktreeId → status); an
     * empty map clears that plugin's statuses there. Returns a cleanup.
     */
    onWorktreeCardStatusesChanged(
      callback: (payload: {
        pluginId: string;
        projectId: string;
        statuses: Record<string, import("../plugin.js").PluginWorktreeCardStatus>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin readiness checks (#13806). The callback fires with
     * one plugin's COMPLETE map for one project (worktreeId → checks); an empty
     * map clears that plugin's checks there. Returns a cleanup.
     */
    onWorktreeReviewChecksChanged(
      callback: (payload: {
        pluginId: string;
        projectId: string;
        checks: Record<string, import("../plugin.js").PluginWorktreeReviewCheck[]>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin terminal header statuses (#13802). The callback fires
     * with one plugin's COMPLETE map for one project (terminalId → status); an
     * empty map clears that plugin's statuses there. Returns a cleanup.
     */
    onTerminalStatusesChanged(
      callback: (payload: {
        pluginId: string;
        projectId: string;
        statuses: Record<string, import("../plugin.js").PluginTerminalStatus>;
      }) => void
    ): () => void;
    /**
     * Subscribe to plugin runtime panel menus (#13213). The callback fires with
     * one plugin's COMPLETE current map (`panelId → items`); an empty map clears
     * that plugin's lists, as on unload. Returns a cleanup.
     */
    onPanelMenusChanged(
      callback: (payload: {
        pluginId: string;
        menus: Record<
          string,
          readonly import("../../utils/pluginPanelMenuItems.js").PublishedPanelMenuItem[]
        >;
      }) => void
    ): () => void;
    /**
     * Subscribe to a plugin's running actions: the callback fires with its
     * COMPLETE set of action ids whose handlers are in flight, however they were
     * dispatched; an empty list means none. Returns a cleanup.
     */
    onActionsRunningChanged(
      callback: (payload: { pluginId: string; actionIds: string[] }) => void
    ): () => void;
    /**
     * Subscribe to `daintree://` deep-link intents (#9559). Fires when the OS
     * hands the app a deep link; the callback opens the Plugin Manager. Returns
     * a cleanup.
     */
    onDeepLink(callback: (intent: import("../plugin.js").PluginDeepLinkIntent) => void): () => void;
    /**
     * Subscribe to double-clicked `.dntr` archives awaiting install
     * confirmation (#11280). One call per archive, in arrival order.
     */
    onArchiveInstallIntent(
      callback: (intent: import("../plugin.js").PluginArchiveInstallIntent) => void
    ): () => void;
    /**
     * Fire-and-forget: hand main a batch of plugin view cost observations
     * drained from this renderer's `pluginViewMetrics` registry, each tagged
     * with the plugin load it was observed against. Main validates, clamps and
     * drops reports for plugins it has not loaded or for a load it has retired.
     */
    reportViewMetrics(reports: import("./pluginMetrics.js").PluginRendererMetricsEnvelope[]): void;
    /**
     * Fire-and-forget: the kind of panel holding DOM focus in this project
     * view, or `kind: null` when none does. Main combines it with window and
     * project-view focus for `host.onDidChangeFocusedPanel` (#13221).
     */
    reportFocusedPanel(report: import("../plugin.js").PluginFocusedPanel): void;
    /**
     * Subscribe to presence changes pushed to this view's project (#13813) —
     * the view half of `host.onDidChangeProjectPresence`, behind the SDK's
     * `useProjectPresence()`. Read `getProjectPresence()` for the current
     * state. Returns a cleanup.
     */
    onProjectPresenceChanged(
      callback: (presence: import("../plugin.js").PluginProjectPresence) => void
    ): () => void;
    /**
     * Subscribe to per-plugin perf snapshots, pushed at most once a second and
     * only while at least one listener is attached (worker memory is sampled
     * only then). Each push carries every tracked plugin; read
     * `getPerfSnapshots()` for the initial state. Returns a cleanup.
     */
    onPerfSnapshotsChanged(
      callback: (snapshots: import("../pluginMetrics.js").PluginPerfSnapshot[]) => void
    ): () => void;
    /**
     * Plugins that had a host push delivered to their listeners in this
     * renderer with a dispatch overlapping `[start, end]`, both on this page's
     * `performance.now()` clock. A local read of the last deliveries the
     * preload recorded, for long-frame attribution; no IPC.
     */
    pluginsWithPushDeliveriesDuring(start: number, end: number): string[];
    /** Subscribe to plugin panel kind registry changes. Returns a cleanup. */
    onPanelKindsChanged(
      callback: (payload: {
        kinds: import("../../config/panelKindRegistry.js").PanelKindConfig[];
      }) => void
    ): () => void;
    /** Subscribe to plugin agent registry changes. Returns a cleanup. */
    onAgentsChanged(
      callback: (payload: {
        agents: Record<string, import("../../config/agentRegistry.js").AgentConfig>;
        complete: boolean;
      }) => void
    ): () => void;
    /** Subscribe to plugin-contributed recipe changes (#11860). Returns a cleanup. */
    onRecipesChanged(
      callback: (payload: {
        recipes: import("../project.js").TerminalRecipe[];
        complete: boolean;
      }) => void
    ): () => void;
    /** Subscribe to plugin tour registry changes (#12773). Returns a cleanup. */
    onToursChanged(
      callback: (payload: { tours: import("../plugin.js").PluginTourDescriptor[] }) => void
    ): () => void;
    /** Subscribe to plugin hosted-view registry changes (#13770). Returns a cleanup. */
    onHostedViewsChanged(
      callback: (payload: { views: import("../plugin.js").PluginHostedViewDescriptor[] }) => void
    ): () => void;
    /** Subscribe to the plugin theme catalog (#13832). Returns a cleanup. */
    onThemesChanged(
      callback: (payload: {
        themes: import("../appTheme.js").AppColorScheme[];
        fallbackSchemeId?: string;
      }) => void
    ): () => void;
    /** Subscribe to plugin custom-icon snapshot changes (#13143). Returns a cleanup. */
    onIconsChanged(
      callback: (payload: {
        icons: import("../../config/pluginCustomIcon.js").PluginCustomIconAsset[];
      }) => void
    ): () => void;
    /** Subscribe to plugin toolbar button registry changes. Returns a cleanup. */
    onToolbarButtonsChanged(
      callback: (payload: {
        buttons: import("../../config/toolbarButtonRegistry.js").ToolbarButtonConfig[];
        complete: boolean;
      }) => void
    ): () => void;
    /** Subscribe to plugin launch-entry registry changes (#13788). Returns a cleanup. */
    onLaunchEntriesChanged(
      callback: (payload: { entries: import("../plugin.js").PluginLaunchEntryConfig[] }) => void
    ): () => void;
    /** Subscribe to plugin layout registry changes (#13780). Returns a cleanup. */
    onLayoutsChanged(
      callback: (payload: { layouts: import("../plugin.js").PluginLayoutConfig[] }) => void
    ): () => void;
    /** Subscribe to plugin keybinding registry changes. Returns a cleanup. */
    onKeybindingsChanged(
      callback: (payload: {
        keybindings: import("../plugin.js").PluginKeybindingDescriptor[];
        complete: boolean;
      }) => void
    ): () => void;
    /** Subscribe to plugin context-menu item registry changes. Returns a cleanup. */
    onContextMenuItemsChanged(
      callback: (payload: {
        items: Array<{
          pluginId: string;
          item: import("../plugin.js").ContextMenuContribution;
        }>;
        complete: boolean;
      }) => void
    ): () => void;
  };
  crashRecovery: {
    getPending(): Promise<import("./crashRecovery.js").PendingCrash | null>;
    resolve(action: import("./crashRecovery.js").CrashRecoveryAction): Promise<void>;
    getConfig(): Promise<import("./crashRecovery.js").CrashRecoveryConfig>;
    setConfig(
      config: Partial<import("./crashRecovery.js").CrashRecoveryConfig>
    ): Promise<import("./crashRecovery.js").CrashRecoveryConfig>;
  };
  // help is generated — see GeneratedElectronAPI.
  perf: {
    flushMarks(payload: import("../../perf/marks.js").RendererPerfFlushPayload): void;
  };
  demo?: {
    moveTo(x: number, y: number, durationMs?: number): Promise<void>;
    moveToSelector(
      selector: string,
      durationMs?: number,
      offsetX?: number,
      offsetY?: number
    ): Promise<void>;
    click(): Promise<void>;
    type(selector: string, text: string, cps?: number): Promise<void>;
    screenshot(): Promise<DemoScreenshotResult>;
    waitForSelector(selector: string, timeoutMs?: number): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    sleep(durationMs: number): Promise<void>;
    scroll(selector: string): Promise<void>;
    drag(fromSelector: string, toSelector: string, durationMs?: number): Promise<void>;
    pressKey(
      key: string,
      code?: string,
      modifiers?: Array<"mod" | "ctrl" | "shift" | "alt" | "meta">,
      selector?: string
    ): Promise<void>;
    typeInTerminal(selector: string, text: string, cps?: number): Promise<void>;
    sendKeyToTerminal(selector: string, key: DemoTerminalKey): Promise<void>;
    spotlight(selector: string, padding?: number): Promise<void>;
    dismissSpotlight(): Promise<void>;
    annotate(
      selector: string,
      text: string,
      position?: DemoAnnotationPlacement,
      size?: DemoAnnotationSize,
      id?: string
    ): Promise<DemoAnnotateResult>;
    dismissAnnotation(id?: string): Promise<void>;
    waitForIdle(settleMs?: number, timeoutMs?: number): Promise<void>;
    startCapture(payload: DemoStartCapturePayload): Promise<DemoStartCaptureResult>;
    sendCaptureChunk(captureId: string, data: Uint8Array): void;
    sendCaptureStop(captureId: string, chunkCount: number, error?: string): void;
    stopCapture(): Promise<DemoStopCaptureResult>;
    getCaptureStatus(): Promise<DemoCaptureStatus>;
    onExecCommand(
      channel: string,
      callback: (payload: Record<string, unknown>) => void
    ): () => void;
    sendCommandDone(requestId: string, error?: string): void;
  };
}

export type MicPermissionStatus =
  | "granted"
  | "denied"
  | "not-determined"
  | "restricted"
  | "unknown";

/**
 * The transcription model is single-valued: `gpt-live-transcribe` replaced the
 * retired `gpt-realtime-whisper`, and the provider — not the model — is what
 * selects the backend, so there is no user-facing model choice. Kept as a named
 * type (rather than inlining the literal) so the persisted setting and this
 * union stay recognizably one concept. Widening this to a real union would also
 * mean replacing the single-target normalizer in `getVoiceSettings` with
 * valid-choice preservation.
 */
export type VoiceTranscriptionModel = "gpt-live-transcribe";

/**
 * Transcription backend. Each provider owns its own WebSocket protocol, audio
 * framing, and turn-detection behavior:
 *
 * - "openai": OpenAI Realtime (`gpt-live-transcribe`). Segmentation is driven by
 *   a client-side VAD side-chain — see the `turn_detection` note in
 *   `OpenAITranscriptionProvider`.
 * - "deepgram": Deepgram Nova-3 streaming. Native server-side VAD / endpointing,
 *   so no client commit timer is needed.
 * - "grok": xAI's `grok-voice-transcribe-2.0` streaming. Server-side endpointing
 *   like Deepgram's, with utterance finals that restate the whole utterance.
 * - "local": NVIDIA's Nemotron 3.5 ASR Streaming on this device, from a model
 *   downloaded on first use. Client-side VAD like OpenAI's; nothing leaves the
 *   machine to transcribe.
 */
export type VoiceTranscriptionProvider = "openai" | "deepgram" | "grok" | "local";

/**
 * The model cleanup and spoken rewrite run on, the user's choice in settings.
 * `shared/config/voiceCorrection.ts` lists the same models
 * (`VOICE_CLEANUP_MODELS`) and names the default (`VOICE_CLEANUP_AI_MODEL`).
 */
export type VoiceCorrectionModel =
  | "gpt-6.1-terra"
  | "gpt-6-luna"
  | "claude-haiku-5-5"
  | "claude-sonnet-5-5";

/**
 * How long one passage's cleanup took, in its two parts, and what it ran on:
 * timings only, nothing of the passage.
 */
export interface VoiceCorrectionPace {
  /** "endpoint" for any model on an inference endpoint, whose ids are free-form. */
  model: VoiceCorrectionModel | "endpoint";
  effort: VoiceReasoningEffort;
  /** From main taking the request to the reply's first text: the request and its thinking. */
  firstTextMs: number;
  /** From the reply's first text to its last. */
  outputMs: number;
}

/**
 * The API cleanup and spoken rewrite go to. Each has its own models
 * (`VOICE_CLEANUP_MODELS_BY_PROVIDER`) and its own key.
 */
export type VoiceCorrectionProvider = "openai" | "anthropic";

/** Where cleanup and spoken rewrite go: a built-in provider, or one of this device's saved inference endpoints. */
export type VoiceCleanupProvider = VoiceCorrectionProvider | "endpoint";

/** The inference endpoint APIs cleanup can speak. */
export type VoiceCleanupEndpointApi = Extract<
  InferenceApiFamily,
  "openai-responses" | "anthropic-messages"
>;

/** One of this device's inference endpoints as the cleanup provider list shows it: never its key. */
export interface VoiceCleanupEndpointOption {
  id: string;
  name: string;
  /** Changes with every edit, so a result can be told from one for the endpoint before it. */
  revision: number;
  /** The endpoint's default model, used when settings name no other. */
  model?: string;
  /**
   * The APIs it serves that cleanup speaks, the default first. `insecure`
   * marks one over plain HTTP to another machine, which cleanup won't use.
   */
  apis: Array<{ api: VoiceCleanupEndpointApi; insecure: boolean }>;
}

/**
 * A cleanup failure that will keep happening until the account or its
 * settings change: a code, never the provider's message (#14963).
 */
export interface VoiceCleanupFailure {
  reason:
    | "key_rejected"
    | "billing_required"
    | "region_refused"
    | "access_denied"
    // An inference endpoint's own: settings it can't be used with, then requests it didn't serve.
    | "endpoint_removed"
    | "endpoint_api_missing"
    | "endpoint_insecure"
    | "endpoint_model_missing"
    | "endpoint_key_unreadable"
    | "endpoint_unreachable"
    | "endpoint_timed_out"
    | "endpoint_error"
    | "endpoint_unusable_reply";
  provider: VoiceCleanupProvider;
  /** The endpoint's name, while it is still saved. */
  endpointName?: string;
  /** The HTTP status the endpoint answered with, for one that refused the request. */
  status?: number;
}

/**
 * What a test cleanup on the chosen inference endpoint came to. The test sends
 * only a fixed sentence and the core prompt, so the server's own message can
 * echo nothing the user wrote; no other cleanup keeps one.
 */
export type VoiceCleanupTestResult =
  | { status: "passed"; ms: number }
  | { status: "failed"; failure: VoiceCleanupFailure; serverMessage?: string };

/**
 * Paragraphing strategy for voice dictation.
 *
 * "spoken-command" (default): The user says "new paragraph" to insert a paragraph break.
 *   Spoken commands ("new paragraph" → \n\n, "new line" → \n, and a final "send it",
 *   which sends the prompt) are transcribed literally by the upstream service and
 *   rewritten post-hoc by the IPC handler. Shift+Enter is always available for a break.
 *
 * "manual": Paragraph breaks are inserted only via Shift+Enter. No spoken commands.
 *   Best for users who prefer keyboard control or find spoken formatting commands awkward.
 */
export type VoiceParagraphingStrategy = "spoken-command" | "manual";

/**
 * Recording mode for voice dictation.
 *
 * "tap-or-hold" (default): Recording starts on key down. A quick tap keeps
 *   recording until the next press; a hold longer than ~400ms stops on release,
 *   unless no speech was heard yet, in which case it counts as a tap.
 *
 * "toggle": Pressing the voice shortcut starts recording; pressing it
 *   again stops recording. Recording persists until the user explicitly ends it.
 *
 * "push-to-talk": Recording is bound to the keyboard shortcut press. Pressing and
 *   holding the voice shortcut starts recording; releasing the trigger key stops
 *   recording and drains the transcript into the editor without auto-submitting.
 *   Escape still cancels. The toolbar button remains toggle-only regardless of mode.
 */
export type VoiceRecordingMode = "tap-or-hold" | "toggle" | "push-to-talk";

export interface VoiceInputSettings {
  enabled: boolean;
  openaiApiKey: string;
  /** API key for the Deepgram transcription provider. Empty string when unset. */
  deepgramApiKey: string;
  /** xAI API key for the Grok transcription provider. Empty string when unset. */
  xaiApiKey: string;
  /** Anthropic API key for Claude cleanup. Empty string when unset. */
  anthropicApiKey: string;
  language: string;
  /**
   * The user's dictionary, oldest entry first. Main owns every write: the
   * renderer changes it only through the `voiceDictionary` operations, never
   * through `setSettings`.
   */
  dictionary: VoiceDictionaryEntry[];
  /** Which transcription backend to use. Defaults to "openai". */
  transcriptionProvider: VoiceTranscriptionProvider;
  transcriptionModel: VoiceTranscriptionModel;
  correctionEnabled: boolean;
  /** What cleans up and rewrites. Defaults to "openai". */
  correctionProvider: VoiceCleanupProvider;
  /**
   * One of the built-in provider's own models (`VOICE_CLEANUP_MODELS_BY_PROVIDER`).
   * Unused, and kept, while an inference endpoint is chosen.
   */
  correctionModel: VoiceCorrectionModel;
  /** The inference endpoint (#18446) cleanup runs on when the provider is "endpoint": one of this device's. */
  correctionEndpointId?: string;
  /** The API the endpoint is asked through. */
  correctionEndpointApi?: VoiceCleanupEndpointApi;
  /** A model other than the endpoint's default; empty follows the endpoint. */
  correctionEndpointModel?: string;
  correctionCustomInstructions: string;
  /** Controls how paragraph breaks are inserted during dictation. Defaults to "spoken-command". */
  paragraphingStrategy: VoiceParagraphingStrategy;
  /** When enabled, voice commands like "link to X" resolve to @file references. Defaults to true. */
  resolveFileLinks: boolean;
  /** Microphone device ID to use for recording. Empty string means system default. */
  deviceId: string;
  /**
   * The chosen microphone's name when it was picked, so settings can still name
   * it while it is unplugged. Display only: never used to find or open a mic.
   */
  deviceLabel: string;
  /** OpenAI Organization ID for legacy sk- keys. Sent as OpenAI-Organization header. */
  organizationId: string;
  /** OpenAI Project ID for legacy sk- keys. Sent as OpenAI-Project header. */
  projectId: string;
  /** Controls whether recording is held, toggled, or either by press length. Defaults to "tap-or-hold". */
  recordingMode: VoiceRecordingMode;
  /**
   * Runtime-only. Context keyterms (custom dictionary + project/branch/terminal
   * context) assembled at session start and frozen for the session's lifetime.
   * Deepgram injects them into the streaming URL as repeated `keyterm=` params;
   * OpenAI sends them as a native `keywords` array plus a bounded free-form
   * prompt, both built from the same sanitized list. Populated by the
   * voice-input start handler — never persisted to the store or supplied by the
   * renderer. Reconnects reuse this snapshot.
   */
  keyterms?: string[];
  /**
   * Words learned from the user's manual corrections to dictated text, pending
   * explicit accept/dismiss. Never added to `dictionary` silently, and, like
   * it, written only by main.
   */
  suggestedDictionary: SuggestedDictionaryEntry[];
  /** Suggestions the user dismissed, so the same substitution is never offered again. Written only by main. */
  dismissedSuggestions: DismissedSuggestion[];
  /** When enabled, manual corrections to dictated text surface as suggested dictionary words. Defaults to true. */
  learnFromCorrections: boolean;
}

/** What `voiceInput.setSettings` accepts: everything except the main-owned and runtime-only fields. */
export type VoiceInputSettingsPatch = Partial<
  Omit<
    VoiceInputSettings,
    "dictionary" | "suggestedDictionary" | "dismissedSuggestions" | "keyterms"
  >
>;

/** Where a dictionary entry came from. */
export type VoiceDictionarySource = "manual" | "learned" | "imported";

/** One dictionary term and how it tends to be misheard. */
export interface VoiceDictionaryEntry {
  /** The written form, in the exact casing to produce (e.g. "Zustand"). Unique ignoring case. */
  term: string;
  /** Phrases the transcriber has produced for this term (e.g. "zoo stand"), unique ignoring case. */
  heardAs: string[];
  source: VoiceDictionarySource;
  /** Epoch ms when the entry was added. Entries migrated from the old word list share one time. */
  addedAt: number;
}

/**
 * The project vocabulary one dictation runs with, as main read it at the start.
 * Sent to the owner only when the project has terms.
 */
export interface VoiceSessionVocabulary {
  sessionId: string;
  vocabulary: VoiceDictionaryEntry[];
}

/** The dictionary and its suggestion queue as main holds them after an operation. */
export interface VoiceDictionaryState {
  dictionary: VoiceDictionaryEntry[];
  suggestedDictionary: SuggestedDictionaryEntry[];
}

/**
 * What to do with a heard-as phrase another entry in the same dictionary
 * already has: refuse the whole change, leave the phrase out, or take it from
 * that entry. Only the entry listed first ever fires for a phrase.
 */
export type HeardAsConflictPolicy = "reject" | "skip" | "move";

/** A heard-as phrase an add or edit asked for that another entry already has. */
export interface HeardAsConflict {
  /** The phrase as it was asked for. */
  phrase: string;
  /** The term of the entry the phrase fires for now. */
  owner: string;
}

/** An add or edit of the user's dictionary, and the phrases it didn't get. */
export interface VoiceDictionaryChange extends VoiceDictionaryState {
  /** Left out under "skip"; under "reject", why nothing changed. Empty otherwise. */
  conflicts: HeardAsConflict[];
}

/** An add or edit of a project's dictionary, and the phrases it didn't get. */
export interface ProjectVoiceDictionaryChange {
  dictionary: VoiceDictionaryEntry[];
  conflicts: HeardAsConflict[];
}

/** A word and what it was heard as, the pair a dismissed suggestion keeps from coming back. */
export interface DismissedSuggestion {
  word: string;
  utterance: string;
}

/** A dictionary word suggested from a user's manual correction, with provenance. */
export interface SuggestedDictionaryEntry {
  /** The corrected term, in the casing the user typed (e.g. "Zustand"). */
  word: string;
  /** The misheard phrase it replaced, shown as provenance (e.g. "zoo stand"). */
  utterance: string;
  /** Epoch ms when the suggestion was last observed. */
  suggestedAt: number;
  /** How many times this substitution has been seen. */
  frequency: number;
}

export type HelpAssistantAuditRetention = 7 | 30 | 0;

export type HelpAssistantIdleHibernateMinutes = 0 | 5 | 15 | 30 | 60 | 120;

/**
 * Whether the assistant's confirm-gated Daintree actions ask first (#12874).
 * `inherit` follows the assistant agent's effective "Skip permission prompts"
 * setting, its own if it has one, else the global (#14141); `always-ask` keeps
 * Daintree's dialog regardless; `never-ask` skips it whatever the agent's
 * setting says (#12989); `ask-except` asks for everything but the calls listed
 * in `daintreeConfirmationsExcept` (#16752).
 */
export type HelpAssistantDaintreeConfirmations =
  | "inherit"
  | "always-ask"
  | "never-ask"
  | "ask-except";

export interface HelpAssistantSettings {
  /** Allow the help assistant to search Daintree documentation. Defaults to true. */
  docSearch: boolean;
  /** Allow the help assistant to call Daintree control tools via the local MCP. Defaults to true. */
  daintreeControl: boolean;
  /**
   * Wire the runbook-search MCP server and require the assistant to load the
   * runbook for a task before acting. Only takes effect while `daintreeControl`
   * is on. Defaults to true.
   */
  runbookSearch: boolean;
  /**
   * MCP tool set the help assistant runs with — controls which Daintree
   * actions the assistant can call. Defaults to `"core"`.
   */
  tier: HelpAssistantTier;
  /**
   * Run the assistant without its per-tool confirmation gate. One flag, but
   * each backend honours it differently — Claude gets
   * `--dangerously-skip-permissions` plus `defaultMode: "bypassPermissions"` in
   * the session's `.claude/settings.json`, and Codex gets
   * `--dangerously-bypass-approvals-and-sandbox`. The canonical per-agent flag lives in `DEFAULT_DANGEROUS_ARGS`
   * and is only appended for agents declaring `supports.permissionBypass`; see
   * the help-launch branch in `electron/ipc/handlers/terminal/lifecycle.ts`.
   * Defaults to false.
   */
  bypassPermissions: boolean;
  /** How long to retain help-session audit logs. 7 = 7 days, 30 = 30 days, 0 = off. Defaults to 7. */
  auditRetention: HelpAssistantAuditRetention;
  /**
   * Model the assistant launches each agent with, keyed by agent ID and
   * injected as `--model <id>` ahead of {@link customArgs} so a `--model` in
   * custom args still wins as the advanced override. Model IDs are
   * agent-specific, so an agent only ever reads its own entry. An absent entry
   * means the agent's recommended assistant model
   * (`AgentConfig.assistantDefaultModel`); an empty string means "use the
   * CLI's default model" (no flag). Settings reads never contain `null`; in a
   * `setSettings` patch, `null` removes that agent's entry and agents the
   * patch doesn't name are left as they are. Defaults to `{}`.
   */
  modelIds: Record<string, string | null>;
  /** Whitespace-separated CLI flags appended at assistant launch (advanced override). Defaults to "". */
  customArgs: string;
  /**
   * Minutes the assistant panel must be continuously hidden before its PTY is
   * gracefully shut down to capture the agent's resume session ID. 0 disables
   * idle hibernation. Defaults to 5 — hiding is a layout gesture, so an idle
   * hidden assistant releases its memory quickly and reopening resumes the
   * same conversation transparently (return-to-panel rates fall off within a
   * few minutes; a hidden-idle reclaim in this range matches Chrome's
   * Memory Saver tiers).
   */
  idleHibernateMinutes: HelpAssistantIdleHibernateMinutes;
  /**
   * Load `mcp.json` (MCP servers) and `hooks.json` (Claude hooks) from
   * `~/.daintree/assistant` into new assistant sessions. Both run programs, so
   * they are opt-in and never read from a project's `.daintree/assistant`.
   * Defaults to false.
   */
  loadGlobalHooksAndServers: boolean;
  /**
   * Whether help sessions' Daintree confirmations are skipped: always under
   * `never-ask`, while the assistant agent skips permission prompts under
   * `inherit`. Read per dispatch, not snapshotted at launch. Defaults to
   * `"inherit"`.
   */
  daintreeConfirmations: HelpAssistantDaintreeConfirmations;
  /**
   * The tool ids the assistant may call without asking while
   * `daintreeConfirmations` is `ask-except` (#16752), kept to the delegable
   * ones in `shared/config/assistantConfirmationDelegation.ts`. Ignored in
   * every other mode. Defaults to none.
   */
  daintreeConfirmationsExcept: string[];
  /**
   * Whether this machine, as a host, takes another machine's assistant's
   * `host.call` (#13493): runs its own Daintree tools for it, including
   * finding, starting and messaging this machine's assistants (#13496). Each
   * call still passes this machine's own tiers and drive lease.
   * Machine-owned; never travels. Defaults to true.
   */
  acceptRemoteControl: boolean;
  /**
   * What happens when the global session that coordinates is seen stopped on
   * a usage limit while another session runs (#18510): `ask` raises one
   * notification offering the handover, `hand-over` hands coordination and
   * its workers to the lowest-numbered other running session that isn't
   * stopped on a limit, keeping the limited conversation open. Never handed
   * back on its own. Defaults to `"ask"`.
   */
  coordinatorUsageLimit: HelpAssistantCoordinatorUsageLimit;
}

/** The person's choice for a coordinator stopped on a usage limit (#18510). */
export type HelpAssistantCoordinatorUsageLimit = "ask" | "hand-over";

/**
 * One grant currently active for the pinned help session. Covers both the
 * per-tool "Approve once" grants (`kind: "per-tool"`) and the native
 * session-scoped automation grants (`kind: "native"`, #10648). Native grants
 * carry a multi-tool allowlist and a use ceiling; the native-only fields are
 * absent on per-tool grants.
 */
export interface HelpSessionActiveGrant {
  /**
   * The MCP transport session holding the grant — the id a per-tool revoke
   * names, which differs from the public help-session id the snapshot was
   * requested with.
   */
  sessionId: string;
  /**
   * For per-tool grants, the dotted `BuiltInActionId` authorized (e.g.
   * `terminal.kill`). For native grants, `"*"` — the authorized tools are
   * listed in {@link allowedTools}.
   */
  toolId: string;
  /** Absolute epoch millis when the grant expires without refresh. */
  expiresAt: number;
  /**
   * The hard ceiling no use can extend past, in absolute epoch millis. The
   * grant ends at the earlier of this and {@link expiresAt}.
   */
  maxExpiresAt?: number;
  /** TTL the grant was minted with, in milliseconds. */
  ttlMs: number;
  /** Discriminates the grant kind. Defaults to `"per-tool"` when absent. */
  kind?: "per-tool" | "native";
  /** Stable UUID of a native grant — the revoke target. Native grants only. */
  grantId?: string;
  /** Dotted `BuiltInActionId`s a native grant authorizes. Native grants only. */
  allowedTools?: string[];
  /** Use ceiling a native grant was minted with. Native grants only. */
  maxUses?: number;
  /** Uses left on a native grant. Native grants only. */
  remainingUses?: number;
}

/**
 * Live status snapshot of the currently pinned help session — the effective
 * tier the session is *running at right now* (which a renderer-approved
 * "Always allow" elevation can raise above the configured
 * {@link HelpAssistantSettings.tier} default) plus the per-tool grants
 * currently in effect. Distinct from the persisted settings: those describe
 * the default for new sessions, this describes the live one. `connected` is
 * false when there is no pinned help session for the caller's WebContents (no
 * session, or the caller isn't the pinned renderer) — the tier/grants fields
 * then carry safe defaults the UI renders as a quiet "no live session" state.
 */
export interface HelpSessionLiveStatus {
  connected: boolean;
  tier: HelpAssistantTier;
  activeGrants: HelpSessionActiveGrant[];
}
