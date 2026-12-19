/**
 * Public export boundary for `@daintreehq/plugin-sdk`.
 *
 * This module is the single source of truth for the plugin SDK's public type
 * surface. Every symbol re-exported here is a frozen contract — additions are
 * non-breaking, removals are breaking. Plugin authors import from this module
 * (or from `@daintreehq/plugin-sdk` once the package is published in F31).
 *
 * Host-internal types (LoadedPluginInfo, PluginActionDescriptor,
 * BUILT_IN_PLUGIN_CAPABILITIES) live in `./plugin.js` and are intentionally NOT
 * re-exported here. If you add a new forge.js import to `./plugin.js`, you must
 * classify it here first — see docs/plugins/architecture.md#sdk-surface.
 *
 * Entry points:
 *   - `@daintreehq/plugin-sdk`        — this module
 *   - `@daintreehq/plugin-sdk/react`  — the renderer hooks useHostChannel /
 *     usePluginEvent (see plugin-sdk-react.ts)
 */

// ── Manifest authoring ──────────────────────────────────────────────

export type {
  PanelContribution,
  PanelMenuItemContribution,
  ToolbarButtonContribution,
  ToolbarButtonPopover,
  CanopyViewContribution,
  MenuItemContribution,
  MenuItemLocation,
  ViewContribution,
  ViewLocation,
  McpServerContribution,
  PluginCapability,
  BuiltInPluginCapability,
  PluginActionContribution,
  PluginActionResultSchema,
  KeybindingContribution,
  ContextMenuContribution,
  ContextMenuLocation,
  ContextMenuAvailabilityRequest,
  TerminalLinkContribution,
  TerminalLinkUrlContribution,
  TerminalLinkSubject,
  TerminalLinkPatternArgs,
  TerminalLinkUrlArgs,
  PluginManifestScopes,
  PluginNetworkScope,
  PluginFsScope,
  PluginLocalSocketScope,
  WorktreeDeleteNotesContribution,
} from "./plugin.js";

// ── View component props ────────────────────────────────────────────

export type {
  PanelViewProps,
  PluginViewHostContext,
  PluginViewHostKind,
  PluginSettingsViewContext,
  PluginSettingsViewFocus,
  PluginSettingsPageContribution,
} from "./plugin.js";

// ── Application navigation (view-facing) ───────────────────────────

export type {
  PluginApplicationNavigationApi,
  PluginNavigationIntent,
  PluginNavigationLocation,
  PluginNavigationParamValue,
  PluginNavigationRefusal,
  PluginNavigationResult,
} from "./plugin.js";
// A value, not a type: a bundled view marking its own portal container needs
// the attribute name at runtime. A raw `plugin://` view cannot import this, so
// `PanelViewProps.styleRootAttributes` carries the same thing as a prop.
export { PLUGIN_STYLE_ROOT_ATTRIBUTE } from "./plugin.js";
// Values, not types: a worker registers its availability handler on this
// channel at runtime and trims its reasons to the host's limit.
export {
  CONTEXT_MENU_AVAILABILITY_CHANNEL,
  CONTEXT_MENU_AVAILABILITY_REASON_MAX,
  CONTEXT_MENU_AVAILABILITY_TIMEOUT_MS,
} from "./plugin.js";

// ── Panel lifecycle (worker-facing) ─────────────────────────────────

export type {
  PluginPanelLifecycleEvent,
  PluginPanelLifecyclePhase,
  PanelReloadResult,
  WorkerRestartResult,
} from "./plugin.js";

// ── Focused panel (worker-facing) ───────────────────────────────────

export type {
  PluginFocusedPanel,
  PluginFocusedPanelKind,
  PluginFocusedPanelObservation,
} from "./plugin.js";

// ── Project presence (worker-facing) ────────────────────────────────

export type { PluginProjectPresence, PluginProjectPresenceState } from "./plugin.js";

// ── System wake (worker-facing) ─────────────────────────────────────

export type { PluginSystemWakeEvent } from "./plugin.js";

// ── Event routes (manifest + worker-facing) ─────────────────────────

export type { PluginEventRoute, PluginEventRouteEvent, PluginEventRouteWake } from "./plugin.js";

// ── Manifest root ───────────────────────────────────────────────────

export type {
  PluginManifest,
  PluginAuthor,
  AssistantKnowledgeContribution,
  AssistantKnowledgeEntry,
  PluginApplicationDescriptor,
  PluginApplicationDestination,
  PluginApplicationNavigation,
  PluginApplicationNavigationParam,
  PluginApplicationSection,
  PluginApplicationTourRef,
} from "./plugin.js";

// ── Activation contract ─────────────────────────────────────────────

export type {
  PluginActivate,
  PluginHostApi,
  PluginDispatchOptions,
  PluginRemoteHost,
  PluginRemoteHostProject,
  PluginRemoteHostsApi,
  PluginIdentity,
  PluginHostActionsApi,
  PluginActivationApi,
  PluginHostCallOptions,
  PluginPromptCallOptions,
  PluginHostSubscriptionOptions,
  ActionHandler,
  PluginActionContext,
  PluginToastOptions,
  PluginNotifyAction,
  PluginNotifyOptions,
  PluginNotifyResult,
  PluginNotifyTarget,
  PluginTaskApi,
  PluginTaskHandle,
  PluginTaskProgress,
  PluginTaskResult,
  PluginTaskStartOptions,
  PluginPanelBadge,
  PluginToolbarButtonRuntimeState,
  PluginContextValue,
  PluginWorktreeCardStatus,
  PluginWorktreeReviewCheck,
  PluginWorktreeDeleteNote,
  WorktreeDeleteNotesProviderDescriptor,
  WorktreeDeleteNotesProviderImpl,
  PluginTerminalStatus,
  PluginPanelActivity,
  PluginPanelActivityState,
  PluginPanelBadgeColor,
  PluginPanelToolbarItemState,
  PluginQuickPickItem,
  PluginQuickPickOptions,
  PluginInputBoxOptions,
  PluginConfirmOptions,
  PluginLogger,
  PluginProcessApi,
  PluginProcessHandle,
  PluginProcessSpawnOptions,
  PluginProcessMode,
  PluginProcessDataChunk,
  PluginDuplexProcessHandle,
  PluginDuplexProcessSpawnOptions,
  PluginPtyProcessHandle,
  PluginPtyProcessSpawnOptions,
  PluginFsApi,
  PluginFsDirEntry,
  PluginFsStat,
  PluginFsReadWithRevisionResult,
  PluginFsReadFilesOptions,
  PluginFsReadFilesEncoding,
  PluginFsReadFilesEntry,
  PluginFsReadFilesErrorCode,
  PluginFsWatchOptions,
  PluginFsWalkOptions,
  PluginFsWalkEntry,
  PluginFsWalkResult,
  PluginGitApi,
  PluginGitStatus,
  PluginGitStatusFile,
  PluginGitCommitOptions,
  PluginGitCommitResult,
  PluginClipboardApi,
  PluginSystemApi,
  PluginDocumentsApi,
  PluginRenderPdfOptions,
  PluginRenderPdfResult,
  PluginPdfPageSize,
  PluginPdfMargins,
} from "./plugin.js";

// ── Artifacts (host.artifacts) ──────────────────────────────────────

export type {
  PluginArtifact,
  PluginArtifactApi,
  PluginArtifactCreateOptions,
  PluginArtifactDownloadOptions,
  PluginArtifactDownloadRequest,
  PluginArtifactImportSource,
  PluginArtifactListOptions,
  PluginArtifactProgress,
  PluginArtifactSource,
  PluginArtifactUploadOptions,
  PluginArtifactUploadRequest,
  PluginArtifactUploadResult,
} from "./pluginArtifacts.js";

// ── Agent MCP endpoints (host.mcp) ──────────────────────────────────

export type {
  PluginAgentMcpContribution,
  PluginAgentMcpServerSource,
  PluginAgentMcpServerSourceTool,
  PluginAgentMcpToolGroup,
  PluginAgentMcpToolGroupAccess,
  PluginMcpApi,
  PluginMcpToolDefinition,
  PluginMcpToolAnnotations,
  PluginMcpCaller,
  PluginMcpGlobalAssistantCaller,
  PluginMcpLaunchCaller,
  PluginMcpJsonSchema,
} from "./plugin.js";

// ── Settings (host.settings) ────────────────────────────────────────

export type {
  SettingsApi,
  PluginSettingsScope,
  SettingDefinition,
  SettingFieldType,
} from "./plugin.js";

// ── Account (host.account) ──────────────────────────────────────────

export type {
  PluginAccountApi,
  PluginAccountAccessToken,
  PluginAccountContribution,
  PluginAccountIdentity,
  PluginAccountKind,
  PluginAccountRef,
  PluginAccountState,
  PluginAccountTest,
  PluginConnectionContribution,
} from "./plugin.js";

// ── Setup checklist (contributes.setup) ─────────────────────────────

export type {
  PluginSetupStepAction,
  PluginSetupStepContribution,
  PluginSetupStepDone,
} from "./plugin.js";

// ── Project templates (contributes.projectTemplates) ────────────────

export type { ProjectTemplateContribution } from "./plugin.js";

// ── Storage (host.storage) ──────────────────────────────────────────

export type { StorageApi, PluginStorageScope } from "./plugin.js";

// ── Databases (host.db) ─────────────────────────────────────────────

export type {
  PluginDatabaseContribution,
  PluginDatabaseQueryContribution,
  PluginDatabaseQueryParam,
  PluginDatabaseQueryParamFormat,
  PluginDatabaseQueryParamType,
  PluginDatabaseApi,
  PluginDatabase,
  PluginDatabaseStatements,
  PluginDatabaseLocation,
  PluginDatabaseLocationKind,
  PluginDatabaseParams,
  PluginDatabaseRunResult,
  PluginDatabaseColumn,
  PluginDatabaseBackupResult,
  PluginDatabaseChangeEvent,
  PluginDatabaseOpenOptions,
} from "./plugin.js";

// ── IPC (registerHandler, broadcastToRenderer) — ships in v1 ────────

export type {
  PluginIpcContext,
  PluginInvokeOrigin,
  PluginIpcHandler,
  PluginChannelSchema,
  PluginTypedIpcHandler,
  PluginHandlerOptions,
} from "./plugin.js";

// ── Worktree observability ──────────────────────────────────────────

export type {
  PluginWorktreeSnapshot,
  PluginWorktreesResult,
  PluginWorktreesChange,
  PluginWorktreesUnavailableReason,
  PluginWorktreeLinked,
  PluginWorktreeLinkedIssue,
  PluginWorktreeLinkedPR,
  PluginWorktreeStatus,
  PluginWorktreeStatusFile,
  PluginWorktreeFileState,
  PluginWorktreeGitOperation,
  PluginWorktreeSetup,
  PluginWorktreeSetupState,
  PluginWorktreeSetupStage,
  PluginWorktreeSetupStepContext,
  PluginWorktreeSetupStepHandler,
  WorktreeSetupStepContribution,
} from "./plugin.js";

// ── Agent observability ─────────────────────────────────────────────

export type { PluginAgentSnapshot } from "./plugin.js";
export type { AgentState, WaitingReason } from "./agent.js";
export type {
  PluginTerminalKind,
  PluginTerminalInputEvent,
  PluginTerminalInputKind,
  PluginTerminalInputSource,
  PluginTerminalLifecycleEvent,
  PluginTerminalLifecycleEventBase,
  PluginTerminalLifecycleEventType,
} from "./plugin.js";

// ── Reading terminal screens (host.terminals) ───────────────────────

export type {
  PluginTerminalsApi,
  PluginTerminalReadScreenOptions,
  PluginTerminalScreenResult,
} from "./plugin.js";
export type { TerminalInputLine, TerminalInputLineState } from "./terminalStatus.js";

// ── Handing work to agents (host.agents, host.sendToAgent, drag) ────
// The drag contract is runtime values a view needs at `dragstart`, so the
// constants and the helper are value exports.

export type {
  PluginAgentBand,
  PluginAgentCanopyNote,
  PluginAgentInputOptions,
  PluginAgentInputResult,
  PluginAgentInterruptResult,
  PluginAgentKeysInput,
  PluginAgentKeysResult,
  PluginAgentPane,
  PluginAgentPaneObservation,
  PluginAgentRun,
  PluginAgentsApi,
  PluginAllAgentsSnapshot,
  PluginProjectAgentRun,
  PluginProjectAgentsSnapshot,
  PluginSendToAgentOptions,
  PluginSendToAgentResult,
  PluginSendToAgentRefusalReason,
  PluginRunRecipeOptions,
  PluginRunRecipeResult,
  PluginRunRecipeRefusalReason,
} from "./plugin.js";
export type {
  AgentContextDragPayload,
  AgentContextReferenceDragPayload,
  AgentContextDragData,
  AgentContextDataTransfer,
} from "../utils/agentContextDrag.js";
export {
  AGENT_CONTEXT_DRAG_MIME,
  AGENT_CONTEXT_MAX_TEXT_LENGTH,
  AGENT_CONTEXT_MAX_TITLE_LENGTH,
  AGENT_CONTEXT_MAX_SOURCE_LABEL_LENGTH,
  setAgentContextDragData,
  encodeAgentContextDragPayload,
} from "../utils/agentContextDrag.js";

// ── Forge provider contract ─────────────────────────────────────────

export type {
  ForgeProviderImpl,
  ForgeProviderBaseImpl,
  ForgeIssueProviderImpl,
  ForgeCodeProviderImpl,
  AnyForgeProviderImpl,
  ForgeProviderRole,
  ForgeProviderDescriptor,
  ForgeProviderContribution,
  ForgeProviderKind,
} from "./forge.js";

// `localAuthStubs` is a runtime value (the no-op auth methods a local/offline
// provider spreads into its impl), so it is a value export — `export type`
// would strip the binding and break `{ ...localAuthStubs }` at runtime.
export { localAuthStubs } from "../utils/forgeProviderHelpers.js";

// ── File decoration provider contract ───────────────────────────────

export type {
  FileDecorationProviderImpl,
  FileDecorationProviderDescriptor,
  FileDecorationContribution,
} from "./forge.js";

// ── Quick switcher search providers (#13792) ────────────────────────

export type {
  PluginSearchProviderContribution,
  PluginSearchResultTarget,
  PluginSearchResult,
  PluginSearchContext,
  PluginSearchProvider,
} from "./plugin.js";

// ── Element Picker framework providers (#14073) ─────────────────────

export type {
  ElementPickerDetectionKind,
  ElementPickerDetectionRule,
  ElementPickerProviderContribution,
} from "../elementPicker/providers.js";

// ── Agent composer context provider contract (#13795) ───────────────

export type {
  ContextProviderContribution,
  ContextProviderDescriptor,
  ContextProviderImpl,
  ContextProviderItem,
  ContextProviderContent,
  ContextProviderCallOptions,
} from "./pluginContextProvider.js";

// ── Cloud provider contract (#17351) ────────────────────────────────

export type {
  CloudProviderCallCredentials,
  CloudProviderCatalog,
  CloudProviderContribution,
  CloudProviderCreateRequest,
  CloudProviderDescriptor,
  CloudProviderImpl,
  CloudProviderMethod,
  CloudProviderResource,
  CloudProviderSshAccess,
} from "./pluginCloudProvider.js";
export type {
  CloudAccountCheckResult,
  CloudAccountScopeChoice,
  CloudBillingScope,
  CloudCredentialField,
  CloudCredentialValues,
  CloudHostErrorCode,
  CloudLifetimeModel,
  CloudMachineState,
  CloudMachineType,
  CloudProviderCapabilities,
  CloudProviderPersistence,
  CloudProvisioning,
  CloudProvisioningChoice,
  CloudProvisioningDimension,
  CloudProvisioningInput,
  CloudProvisioningOptions,
  CloudProvisioningSelection,
  CloudSshTransport,
  CloudSshTrust,
  CloudSshTunnelCommand,
} from "./cloudHosts.js";

// ── Services between plugins (#14105) ───────────────────────────────

export type {
  PluginServiceCallContext,
  PluginServiceCallOptions,
  PluginServiceCaller,
  PluginServiceContract,
  PluginServiceFailureReason,
  PluginServiceHandlers,
  PluginServiceProvideContribution,
  PluginServiceProviderInfo,
  PluginServiceRequireContribution,
  PluginServiceResult,
  PluginServiceStatus,
  PluginServicesApi,
  PluginServicesContribution,
} from "./pluginServices.js";

// ── File editor contract (#12323, #13809) ───────────────────────────
// The manifest shape and the host-owned document a `location: "fileEditor"`
// view receives as `PanelViewProps.fileDocument`.

export type {
  FileEditorContribution,
  FileEditorMode,
  PluginFileDocument,
  PluginFileDocumentChange,
  PluginFileDocumentReadResult,
  PluginFileDocumentSaveResult,
} from "./plugin.js";

// ── Forge types appearing in worktree projections ───────────────────

export type { NormalizedPRState, ResourceRef, CIStatus } from "./forge.js";

// ── Forge domain types (ForgeProviderImpl method params & returns) ──
// A forge-provider author writing named `toIssue`/`toPR` helpers and typing
// the provider's method signatures must be able to name these from the public
// SDK without reaching into internal app paths. FetchOptions and FileDecoration
// appear directly in ForgeProviderImpl / FileDecorationProviderImpl signatures.

export type {
  Issue,
  PR,
  RepoRef,
  Page,
  Credentials,
  AuthValidation,
  FetchOptions,
  ListOptions,
  RepoMetadata,
  CreateIssueInput,
  ForgeUser,
  ForgeLabel,
  ForgeNumberReference,
  NormalizedIssueState,
  RateLimitInfo,
  FileDecoration,
  ChecksCapability,
  DeploymentsCapability,
  Deployment,
  DeploymentState,
  DeploymentTarget,
  AutoMergeCapability,
  EnableAutoMergeInput,
  EnableAutoMergeResult,
  DisableAutoMergeResult,
  PRMergeIntent,
  PRMergeMethod,
  PRMergeStatus,
  PRCommitSummary,
  RepoMergeSettings,
  CheckRun,
  CheckRunStatus,
  CheckRunConclusion,
  CredentialImportCapability,
  CredentialImportCandidate,
  CredentialImportExpected,
  CredentialImportFailureReason,
  CredentialImportPreview,
  CredentialImportUnavailable,
} from "./forge.js";

// ── Plugin-managed process stream events ────────────────────────────
// A panel author subscribing via `plugin.on(pluginId, PLUGIN_PROCESS_STREAM_CHANNEL)`
// discriminates the streamed events on `kind`. PLUGIN_PROCESS_STREAM_CHANNEL is a
// runtime constant, so it is a value export (not `export type`) — type-only would
// strip the value and break `plugin.on(pluginId, PLUGIN_PROCESS_STREAM_CHANNEL)`.

export type { PluginProcessStreamEvent } from "./ipc/pluginProcess.js";
export { PLUGIN_PROCESS_STREAM_CHANNEL } from "./ipc/pluginProcess.js";

// ── Action dispatch result (host.dispatch return type) ──────────────
// host.dispatch() resolves to ActionDispatchResult, so plugin authors must be
// able to name it and narrow on its error codes from the public SDK.

export type {
  ActionDispatchResult,
  ActionDispatchSuccess,
  ActionDispatchError,
  ActionError,
  ActionErrorCode,
} from "./actions.js";

// ── Built-in action catalog (host.actions.*) — #10561, #10581 ───────
// host.actions.list()/get() project the ActionService manifest to plugins. The
// dispatch surface is typed against ActionId, which narrows to BuiltInActionId
// for IDE autocomplete while staying open to plugin-authored ids (no cast
// needed). ActionKind/ActionDanger/ActionExample appear on the projected entry,
// so authors must be able to name them too.

export type {
  PluginActionManifestEntry,
  PluginCanDispatchResult,
  BuiltInActionId,
  ActionId,
  ActionKind,
  ActionDanger,
  ActionExample,
} from "./actions.js";
