/**
 * Shared types for Daintree
 *
 * This module provides a single source of truth for type definitions
 * used across the main process, renderer process, and preload script.
 */

// Git types
export type {
  GitStatus,
  FileChangeDetail,
  WorktreeChanges,
  StagingFileEntry,
  StagingStatus,
  RepoState,
  GitStatusUnanswered,
  GitStatusUnansweredReason,
  ConflictXYCode,
  ConflictedFileEntry,
  ConflictSideChoice,
  RebaseAction,
  RebaseEntryState,
  RebaseEntry,
  RebaseSequence,
} from "./git.js";

// Worktree types
export type {
  WorktreeMood,
  WorktreeLifecyclePhase,
  WorktreeLifecycleState,
  WorktreeLifecycleStatus,
  Worktree,
  WorktreeState,
  WorktreeListResult,
  WorktreeCreateResult,
  WorktreeSetupStatus,
  WorktreeSetupState,
  WorktreeSetupStage,
  WorktreeSetupClone,
  WslGitEligibility,
} from "./worktree.js";

// Notification types
export type { NotificationType, Notification, NotificationPayload } from "./notification.js";

// Agent types
export type { AgentState, AgentStateChangeTrigger, WaitingReason } from "./agent.js";
export type { TerminalCheckResult } from "./checkResult.js";

// Panel types
export type {
  BuiltInPanelKind,
  PanelKind,
  PanelLocation,
  PanelInstance,
  TabGroupLocation,
  TabGroup,
  PanelTitleMode,
  TerminalRestartError,
  TerminalReconnectError,
  TerminalScrollbackRestoreError,
  TerminalRuntimeStatus,
  PersistableFlowStatus,
  FutureSABFlowStatus,
  TerminalSpawnSource,
  AddPanelFocusPolicy,
  TerminalInstance,
  PtySpawnOptions,
  TerminalDimensions,
  DockMode,
  DockRenderState,
  PanelExitBehavior,
  ViewportPresetId,
} from "./panel.js";

// Panel type guards and enums (value exports)
export { isBuiltInPanelKind, TerminalRefreshTier } from "./panel.js";

// Panel creation options (discriminated union)
export type {
  AddPanelOptionsBase,
  TerminalPanelOptions,
  BrowserPanelOptions,
  DevPreviewPanelOptions,
  ExtensionPanelOptions,
  AddPanelOptions,
} from "./addPanelOptions.js";

// Browser types
export type { BrowserHistory } from "./browser.js";

// Project types
export {
  isAwaitingClone,
  isGitBackedProject,
  isPluginRecipe,
  pickAgentVisibleProjectSettings,
} from "./project.js";
export type {
  ProjectStatus,
  ProjectCloneState,
  Project,
  ProjectAddOptions,
  ProjectCreationIdentity,
  ProjectRepoStats,
  TerminalSnapshot,
  PanelSnapshot,
  TerminalLayout,
  ProjectState,
  RecipeTerminalType,
  RecipeTerminal,
  TerminalRecipe,
  RecipeAutoAssign,
  PluginRecipeOrigin,
  PluginRecipeMetadata,
  PluginRecipeMetadataPatch,
  RecipeNameCollision,
  RunCommand,
  ProjectSettings,
  AgentVisibleProjectSettings,
  AgentVisibleProjectSettingsKey,
  ProjectTerminalSettings,
  CopyTreeSettings,
  FleetSavedScope,
  SnapshotFleetSavedScope,
  PredicateFleetSavedScope,
} from "./project.js";

// Scratch types
export type { Scratch } from "./scratch.js";

// IPC types - communication payloads
export type {
  // Terminal IPC types
  TerminalSpawnOptions,
  TerminalState,
  TerminalDataPayload,
  TerminalResizePayload,
  TerminalKillPayload,
  TerminalExitPayload,
  TerminalErrorPayload,
  BackendTerminalInfo,
  TerminalReconnectResult,
  TerminalInfoPayload,
  TerminalLocation,
  SemanticSearchMatch,
  SemanticSearchResult,
  // CopyTree IPC types
  CopyTreeOptions,
  CopyTreeGeneratePayload,
  CopyTreeGenerateAndCopyFilePayload,
  CopyTreeInjectPayload,
  CopyTreeCancelPayload,
  CopyTreeStopReason,
  CopyTreeGetFileTreePayload,
  CopyTreeTestConfigOptions,
  CopyTreeTestConfigPayload,
  CopyTreeTestConfigResult,
  CopyTreeResult,
  CopyTreeProgress,
  CopyTreeExclusionReason,
  CopyTreeExclusionSummary,
  CopyTreeBudgetStats,
  CopyTreeTruncatedBy,
  FileTreeNode,
  FileTreeSymlink,
  // Worktree IPC types
  WorktreeRemovePayload,
  WorktreeSetActivePayload,
  WorktreeDeletePayload,
  IssueAssociation,
  AttachIssuePayload,
  DetachIssuePayload,
  // System IPC types
  SystemOpenExternalPayload,
  SystemOpenPathPayload,
  AppMetricsSummary,
  AgentAvailabilityState,
  CliAvailability,
  CliAvailabilitySnapshot,
  AgentCliDetail,
  AgentCliDetails,
  AgentCliProbeSource,
  AgentCliBlockReason,
  AgentVersionInfo,
  AgentUpdateSettings,
  PrerequisiteSpec,
  PrerequisiteSeverity,
  PrerequisiteCheckResult,
  SystemHealthCheckResult,
  // PR detection IPC types
  PRDetectedPayload,
  PRClearedPayload,
  // Issue detection IPC types
  IssueDetectedPayload,
  IssueNotFoundPayload,
  // Project close IPC types
  ProjectCloseResult,
  ProjectSleepOptions,
  ProjectSleepResult,
  SleepRequestWorking,
  ProjectStats,
  BulkProjectStatsEntry,
  BulkProjectStats,
  AssistantPresenceEntry,
  ProjectStatusEntry,
  ProjectStatusMap,
  ForgeRateLimitKind,
  ForgeRateLimitChangedPayload,
  ForgeTokenHealthChangedPayload,
  ForgeCredentialImportFailureReason,
  ForgeCredentialImportFailure,
  ForgeCredentialImportPreviewResult,
  ForgeCredentialImportCommitResult,
  // Per-service connectivity types
  ConnectivityServiceKey,
  ServiceConnectivityStatus,
  ServiceConnectivityPayload,
  ServiceConnectivitySnapshot,
  // Host-owned agent defaults (#13345)
  AgentDefaultsSnapshot,
  AgentDefaultsPatch,
  AgentDefaultsLegacyCandidates,
  // This machine's toolbar agent pins (#14702)
  AgentToolbarPins,
  AgentToolbarPinsSnapshot,
  // This host's inference endpoints (#18446)
  InferenceEndpointsSnapshot,
  // Project presence types
  ProjectPresenceState,
  ProjectPresenceEntry,
  ProjectPresenceSnapshot,
  // Idle terminal notification types
  IdleTerminalNotifyConfig,
  IdleTerminalNotifyPayload,
  IdleTerminalProjectEntry,
  // Session restore types
  SessionRestoreConfig,
  // Window opening types
  WindowOpeningConfig,
  // Keep-awake types
  KeepAwakeConfig,
  KeepAwakeState,
  // Idle background-project auto-close types
  IdleBackgroundAutoCloseConfig,
  IdleBackgroundClosedPayload,
  IdleBackgroundClosedProjectEntry,
  // System Sleep types
  SleepPeriod,
  SystemSleepMetrics,
  // App state types
  SavedRecipeTerminal,
  SavedRecipe,
  AppState,
  HydrateResult,
  // Log types
  LogLevel,
  LogEntry,
  LogFilterOptions,
  // Event inspector types
  EventCategory,
  EventPayload,
  EventRecord,
  EventFilterOptions,
  // Error types
  ErrorType,
  RetryAction,
  ErrorRecord,
  RetryProgressPayload,
  // Agent session types
  Artifact,
  // Agent state change
  AgentStateChangePayload,
  // Agent detection
  AgentDetectedPayload,
  AgentExitedPayload,
  AgentFallbackTriggeredPayload,
  // Artifact types
  ArtifactDetectedPayload,
  SaveArtifactOptions,
  SaveArtifactResult,
  ApplyPatchOptions,
  ApplyPatchResult,
  // Git types
  GitGetFileDiffPayload,
  PushProgressEvent,
  // File search types
  FileSearchPayload,
  FileSearchResult,
  FileReadPayload,
  FileReadResult,
  FileReadErrorCode,
  // Live-change signal for paths no worktree covers
  FileWatchFingerprintPayload,
  FileWatchFingerprintResult,
  // Diff media (image compare) types
  DiffMediaReadFileVersionsPayload,
  DiffMediaSide,
  DiffMediaSideError,
  DiffMediaFileVersions,
  DiffMediaFileVersionsResponse,
  DiffMediaKnownVersions,
  DiffMediaUnchangedSide,
  DiffMediaWireSide,
  // Electron API
  ElectronAPI,
  NotificationSettings,
  VoiceInputSettings,
  VoiceInputSettingsPatch,
  SuggestedDictionaryEntry,
  DismissedSuggestion,
  VoiceDictionaryEntry,
  VoiceDictionarySource,
  VoiceDictionaryState,
  VoiceSessionVocabulary,
  VoiceDictionaryChange,
  ProjectVoiceDictionaryChange,
  HeardAsConflict,
  HeardAsConflictPolicy,
  VoiceInputStatus,
  VoiceTranscriptionModel,
  VoiceTranscriptionProvider,
  VoiceCorrectionModel,
  VoiceCorrectionPace,
  VoiceCorrectionProvider,
  VoiceCleanupEndpointApi,
  VoiceCleanupEndpointOption,
  VoiceCleanupProvider,
  VoiceCleanupTestResult,
  VoiceCleanupFailure,
  VoiceParagraphingStrategy,
  VoiceRecordingMode,
  HelpAssistantSettings,
  HelpAssistantAuditRetention,
  HelpAssistantCoordinatorUsageLimit,
  HelpAssistantIdleHibernateMinutes,
  HelpAssistantDaintreeConfirmations,
  HelpSessionLiveStatus,
  HelpSessionActiveGrant,
  MicPermissionStatus,
  BranchInfo,
  CreateWorktreeOptions,
  // Adaptive backoff
  AdaptiveBackoffMetrics,
  // Terminal config
  TerminalConfig,
  TerminalConfigChange,
  // Worktree config
  WorktreeConfig,
  // IPC Contract Maps
  IpcInvokeMap,
  IpcEventMap,
  IpcEventBusMap,
  EventBusEnvelope,
  IpcInvokeArgs,
  IpcInvokeResult,
  IpcEventPayload,
} from "./ipc.js";

// Config types - application configuration
export type {
  // Panel grid layout config
  PanelLayoutStrategy,
  PanelGridConfig,
  // Opener config
  OpenerConfig,
  OpenersConfig,
  // Quick links config
  QuickLink,
  QuickLinksConfig,
  // Monitor config
  MonitorConfig,
  // Note config
  NoteConfig,
  // Dev server config
  DevServerConfig,
  // UI config
  UIConfig,
  WorktreesConfig,
  GitDisplayConfig,
  // Main config
  DaintreeConfig,
} from "./config.js";

// Keymap types - keyboard shortcuts
export type { BuiltInKeyAction, KeyAction, KeymapPreset, KeyMapConfig } from "./keymap.js";

// Agent settings types - AI agent CLI configuration
export type {
  AgentAccount,
  AgentSettingsEntry,
  AgentSettings,
  DangerousMode,
  PermissionLevel,
  ResumeOnRestart,
  GenerateAgentCommandOptions,
  GenerateAgentFlagsOptions,
} from "./agentSettings.js";

// Agent settings helpers
export {
  DEFAULT_AGENT_SETTINGS,
  DEFAULT_DANGEROUS_ARGS,
  DEFAULT_AUTO_ARGS,
  DANGEROUS_MODES,
  isDangerousMode,
  getDefaultDangerousArgs,
  getPermissionAutoArgs,
  getPluginBypassArgHistory,
  getAgentSettingsEntry,
  resolveEffectivePresetId,
  generateAgentFlags,
  generateAgentCommand,
  buildAgentLaunchFlags,
  buildResumeCommand,
  buildResumeLatestCommand,
  buildAssignedSessionIdArgs,
  supportsSessionIdAssignment,
  supportsExactSessionCapture,
  mintAssignedSessionId,
  assignFreshSession,
  assignmentReopensSession,
  commandNamesSession,
  stripAssignedSessionIdArgs,
  stripConversationSelectorArgs,
  stripConversationSelectorFlags,
  buildLaunchCommandFromFlags,
  isAgentBypassSupported,
  isAgentTerminalBypassSupported,
  resolveEffectiveBypass,
  resolveEffectivePermissionLevel,
  permissionArgsForLevel,
  resolveDangerousMode,
  combineDangerousModes,
  reconcileBypassFlags,
  reconcilePermissionFlags,
  userPermissionArgs,
  reconcileInlineModeFlag,
  resolveKeepDecorations,
  reconcileDecorationFlags,
} from "./agentSettings.js";

// User agent registry types - user-defined agent configuration
export type { UserAgentConfig, UserAgentRegistry } from "./userAgentRegistry.js";
export {
  UserAgentConfigSchema,
  UserAgentRegistrySchema,
  SAFE_AGENT_ID_PATTERN,
} from "./userAgentRegistry.js";

// Per-service connectivity helpers
export { CONNECTIVITY_SERVICE_KEYS } from "./ipc/connectivity.js";

// Diff media helpers
export { DIFF_MEDIA_MAX_BYTES } from "./ipc/diffMedia.js";

// MCP server audit log + runtime state + turn outcomes
export type {
  McpActiveClientInfo,
  McpAuditRecord,
  McpAuditResult,
  McpAuditStats,
  McpAuditSeverity,
  McpConfirmationDecision,
  McpGrantRecord,
  McpGrantRecordType,
  McpGrantRevokedReason,
  McpLogRecord,
  AssistantTurnRecord,
  TurnOutcomeClass,
  McpAnomalySeverity,
  McpAnomalyKind,
  McpAnomalySignal,
  McpRuntimeSnapshot,
  McpRuntimeState,
  ActiveBearerRecord,
  HelpSessionBearerRecord,
  DisconnectBearerResult,
} from "./ipc/mcpServer.js";
export {
  MCP_AUDIT_MIN_RECORDS,
  MCP_AUDIT_MAX_RECORDS,
  MCP_AUDIT_DEFAULT_MAX_RECORDS,
  isAuditRecord,
  isGrantRecord,
} from "./ipc/mcpServer.js";
export type {
  PluginActionAuditRecord,
  PluginActionAuditRecordType,
  PluginActionAuditResult,
  PluginAuditConfig,
} from "./ipc/pluginAudit.js";
export {
  PLUGIN_AUDIT_SCHEMA_VERSION,
  PLUGIN_AUDIT_MIN_RECORDS,
  PLUGIN_AUDIT_MAX_RECORDS,
  PLUGIN_AUDIT_DEFAULT_MAX_RECORDS,
} from "./ipc/pluginAudit.js";

// Run history types - durable recipe/fleet automation outcomes (#9949)
export type {
  RunHistoryRecord,
  RecipeRunHistoryRecord,
  FleetRunHistoryRecord,
  RunHistoryTargetOutcome,
  RunHistoryAppendInput,
} from "./ipc/runHistory.js";
export {
  RUN_HISTORY_SCHEMA_VERSION,
  RUN_HISTORY_DEFAULT_MAX_RECORDS,
  RUN_HISTORY_REASON_MAX_LENGTH,
  RUN_HISTORY_DRAFT_PREVIEW_MAX_LENGTH,
  RUN_HISTORY_TITLE_MAX_LENGTH,
  RUN_HISTORY_MAX_TARGETS,
} from "./ipc/runHistory.js";

// Copy-tree run history - per-project record of copy-tree runs (#11732)
export type {
  CopyTreeHistoryRecord,
  CopyTreeHistoryAppendInput,
  CopyTreeHistoryFile,
  CopyTreeRunSource,
  CopyTreeRunStats,
} from "./ipc/copyTreeHistory.js";
export {
  COPY_TREE_HISTORY_SCHEMA_VERSION,
  COPY_TREE_HISTORY_MAX_RECORDS,
  COPY_TREE_HISTORY_NAME_MAX_LENGTH,
  COPY_TREE_RUN_SOURCES,
} from "./ipc/copyTreeHistory.js";

// Event types - event context for correlation
export type { EventContext } from "./events.js";

// Terminal activity types - semantic activity detection
export type {
  TerminalTaskType,
  TerminalKillOptions,
  TerminalExitContext,
  TerminalActivityStatus,
  TerminalActivity,
  TerminalActivityPayload,
  TerminalGeometry,
  SerializedTerminalSnapshot,
} from "./terminal.js";
export {
  isValidTerminalGeometry,
  isPlausibleTerminalGeometry,
  isUsableTerminalGeometry,
  normalizeTerminalGridDimension,
  MAX_TERMINAL_GRID_DIMENSION,
  COLLAPSED_TERMINAL_COLS,
  COLLAPSED_TERMINAL_ROWS,
  MIN_PLAUSIBLE_TERMINAL_COLS,
  MIN_PLAUSIBLE_TERMINAL_ROWS,
} from "./terminal.js";

// Pty Host types - IPC protocol for terminal management
export type {
  PtyHostSpawnOptions,
  PtyHostRequest,
  PtyHostEvent,
  PtyHostTerminalSnapshot,
  AgentSpawnedPayload,
  AgentOutputPayload,
  AgentCompletedPayload,
  AgentKilledPayload,
  TerminalFlowStatus,
  TerminalStatusPayload,
  TerminalSubmitStatusState,
  TerminalSubmitStatusPayload,
  BroadcastWriteTargetResult,
  BroadcastWriteResultPayload,
  SpawnResult,
  SpawnError,
  SpawnErrorCode,
} from "./pty-host.js";

// A project's own links (#17091)
export type {
  DeclaredProjectLink,
  DeclaredProjectLinkSource,
  ProjectLink,
  ProjectLinkActor,
  ProjectLinkChange,
  ProjectLinkRefusal,
  ProjectLinksChangePayload,
  ProjectLinksChangeResult,
} from "./projectLinks.js";

// Voice types - canonical phase model for voice session and transcript lifecycle
export type {
  RecentDictation,
  VoiceInputError,
  VoiceInputErrorSeverity,
  VoiceLiveLevel,
  VoiceLiveSessionUpdate,
  VoiceMicSignal,
  VoicePauseRequest,
  VoicePublishDetailsRequest,
  VoiceRevealRequest,
  VoiceSessionClockAnchor,
  VoiceSessionPhase,
  VoiceSessionSnapshot,
  VoiceTargetChrome,
  VoiceSessionElsewhere,
  VoiceSessionKind,
  VoiceStopRequest,
  VoiceKeytermSource,
  VoiceSentTerm,
  LastDictationTerms,
  LocalSpeechModelState,
  LocalSpeechModelStatus,
  VoiceSessionEndReason,
  VoiceStartOutcome,
  VoiceTranscriptPhase,
} from "./voice.js";
export {
  isActiveVoiceSession,
  MAX_RECENT_DICTATIONS,
  VOICE_REPLAY_AUDIO_LOST_CODE,
  VOICE_STOP_AUDIO_LOST_CODE,
  VOICE_SNAPSHOT_TRANSCRIPT_MAX_LENGTH,
  voiceLevelFromRms,
} from "./voice.js";

// Workspace Host types - IPC protocol for workspace management
export type {
  WorkspaceHostRequest,
  WorkspaceHostEvent,
  WorkspaceClientConfig,
  WorktreeSnapshot,
  WorktreeTick,
  WorktreeWatchExclusions,
  WorktreeEventVersion,
  MonitorConfig as WorkspaceMonitorConfig,
  CreateWorktreeOptions as WorkspaceCreateWorktreeOptions,
  BranchInfo as WorkspaceBranchInfo,
} from "./workspace-host.js";

// Worktree Port RPC protocol - typed request/response for the dedicated MessagePort
export type {
  WorktreePortProtocol,
  WorktreePortAction,
  WorktreePortPayload,
  WorktreePortResult,
  WorktreePortRequest,
  WorktreePortRequestArgs,
  WorktreePortResourceAction,
} from "./worktree-port.js";

// Project Pulse types - activity heatmap and commit history
export type {
  PulseRangeDays,
  HeatLevel,
  HeatCell,
  CommitItem,
  BranchDeltaToMain,
  ProjectPulse,
  GetProjectPulseOptions,
} from "./pulse.js";

// Native menu types - renderer → main menu templates
export type { MenuItemOption, ShowContextMenuPayload } from "./menu.js";

// Slash command discovery
export type {
  SlashCommand,
  SlashCommandListRequest,
  SlashCommandScope,
  BuiltinSlashCommandEntry,
} from "./slashCommands.js";
export { BUILTIN_SLASH_COMMANDS, getBuiltinSlashCommands } from "./slashCommands.js";

// Declarative agent completion-source schema (discovery engine input)
export type {
  CompletionTrigger,
  CompletionKind,
  CompletionParserName,
  CompletionPlatform,
  CompletionEnvName,
  CompletionConcreteBase,
  CompletionBaseDir,
  CompletionLocation,
  CompletionDerivation,
  CompletionStaticDiscovery,
  CompletionDirectoryDiscovery,
  CompletionDiscovery,
  CompletionSourceConfig,
} from "./completionSources.js";

// Action system types - unified action dispatch and introspection
export type {
  ActionSource,
  ActionKind,
  ActionDanger,
  ActionScope,
  BuiltInActionId,
  ActionId,
  ActionContext,
  ActionDefinition,
  ActionManifestEntry,
  ActionDispatchSuccess,
  ActionDispatchError,
  ActionDispatchResult,
  ActionErrorCode,
  ActionError,
  ActionDispatchOptions,
  ActionDispatchPayload,
} from "./actions.js";

// App Agent types - AI configuration
export type { AppAgentProvider, AppAgentConfig } from "./appAgent.js";

export {
  AppAgentProviderSchema,
  AppAgentConfigSchema,
  DEFAULT_APP_AGENT_CONFIG,
} from "./appAgent.js";

// Agent Capabilities types - query agent registry and metadata
export type { AgentRegistry, AgentMetadata } from "./ipc/agentCapabilities.js";

// Onboarding types
export type {
  OnboardingState,
  ChecklistState,
  ChecklistItems,
  ChecklistItemId,
  TourOnboardingState,
  TourProgressUpdate,
  TourOutcome,
  HelpAssistantTier,
} from "./ipc/maps.js";

// Editor integration types - external editor configuration and discovery
export type {
  KnownEditorId,
  EditorConfig,
  DiscoveredEditor,
  EditorSetConfigPayload,
  EditorSetDefaultPayload,
  EditorClearProjectPreferencePayload,
  EditorGetConfigResult,
} from "./editor.js";

// App theme types - app-wide color scheme system
export type {
  AppColorSchemeTokens,
  AppColorScheme,
  AppThemeConfig,
  ColorVisionMode,
} from "./appTheme.js";

// Telemetry preview types — session-scoped payload mirror
export type {
  SanitizedTelemetryEvent,
  SanitizedTelemetryEventKind,
  SanitizedSentryEvent,
  SanitizedAnalyticsEvent,
  TelemetryPreviewState,
} from "./ipc/telemetryPreview.js";

// Forge provider types — plugin-contributed forge integrations
export type {
  ForgeProviderContribution,
  ForgeProviderDescriptor,
  ForgeProviderEntry,
  ForgeProviderResolutionVia,
  ForgeCapabilityHint,
  ResolvedForgeProvider,
  CredentialField,
  CredentialFieldType,
} from "./forge.js";

// Window-open routing — which window a project open lands in (#12593)
export type {
  ProjectOpenDisposition,
  OpenFoldersInNewWindow,
  ProjectOpenOutcome,
} from "./windowOpen.js";
export {
  PROJECT_OPEN_DISPOSITIONS,
  OPEN_FOLDERS_IN_NEW_WINDOW_VALUES,
  DEFAULT_OPEN_FOLDERS_IN_NEW_WINDOW,
  isProjectOpenDisposition,
  isOpenFoldersInNewWindow,
} from "./windowOpen.js";
