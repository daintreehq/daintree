// Module-scope lazy()/preload() declarations for App.tsx's modal, palette,
// and dialog hosts. These must stay outside any component body — raw import()
// expressions inside a component effect bail React Compiler memoization — and
// this module is imported statically (never via its own lazy()/import()) so its
// code stays in the App.tsx chunk that the V8 compile hint targets by facade path.
import { lazy } from "react";
import { lazyWithPreload } from "./lib/lazyWithPreload";

export const loadE2ENotificationBackdoor = () => import("./lib/e2eNotificationBackdoor");

export const LazyModalHostLayer = lazyWithPreload(
  () => import("./ModalHostLayer"),
  (m) => m.ModalHostLayer
);
export const preloadModalHostLayer = LazyModalHostLayer.preload;

// Direct file import (not the Project barrel) so the lazy chunk doesn't pull
// in barrel siblings. Renders only when no project is open, so it stays off
// the returning-user first-paint path.
export const LazyWelcomeScreen = lazyWithPreload(
  () => import("./components/Project/WelcomeScreen"),
  (m) => m.WelcomeScreen
);
export const preloadWelcomeScreen = LazyWelcomeScreen.preload;

export const LazySettingsDialog = lazyWithPreload(
  () => import("./components/Settings/SettingsDialog"),
  (m) => m.SettingsDialog
);
export const preloadSettingsDialog = LazySettingsDialog.preload;

export const LazyWorktreePalette = lazyWithPreload(
  () => import("./components/Worktree/WorktreePalette"),
  (m) => m.WorktreePalette
);
export const preloadWorktreePalette = LazyWorktreePalette.preload;

export const LazyWorktreeOverviewModal = lazyWithPreload(
  () => import("./components/Worktree/WorktreeOverviewModal"),
  (m) => m.WorktreeOverviewModal
);
export const preloadWorktreeOverviewModal = LazyWorktreeOverviewModal.preload;

export const LazyPilotView = lazyWithPreload(
  () => import("./components/Pilot/PilotView"),
  (m) => m.PilotView
);
export const preloadPilotView = LazyPilotView.preload;

export const LazyCanopyOffer = lazyWithPreload(
  () => import("./components/Canopy/CanopyOffer"),
  (m) => m.CanopyOffer
);
export const preloadCanopyOffer = LazyCanopyOffer.preload;

export const LazyQuickCreatePalette = lazyWithPreload(
  () => import("./components/Worktree/QuickCreatePalette"),
  (m) => m.QuickCreatePalette
);
export const preloadQuickCreatePalette = LazyQuickCreatePalette.preload;

export const LazyCrossWorktreeDiff = lazyWithPreload(
  () => import("./components/Worktree/CrossWorktreeDiff"),
  (m) => m.CrossWorktreeDiff
);
export const preloadCrossWorktreeDiff = LazyCrossWorktreeDiff.preload;

export const LazySendToAgentPalette = lazyWithPreload(
  () => import("./components/Terminal/SendToAgentPalette"),
  (m) => m.SendToAgentPalette
);
export const preloadSendToAgentPalette = LazySendToAgentPalette.preload;

export const LazyPanelPalette = lazyWithPreload(
  () => import("./components/PanelPalette/PanelPalette"),
  (m) => m.PanelPalette
);
export const preloadPanelPalette = LazyPanelPalette.preload;

export const LazyActionPalette = lazyWithPreload(
  () => import("./components/ActionPalette/ActionPalette"),
  (m) => m.ActionPalette
);
export const preloadActionPalette = LazyActionPalette.preload;

export const LazyQuickSwitcher = lazyWithPreload(
  () => import("./components/QuickSwitcher/QuickSwitcher"),
  (m) => m.QuickSwitcher
);
export const preloadQuickSwitcher = LazyQuickSwitcher.preload;

export const LazyProjectSwitcherPalette = lazyWithPreload(
  () => import("./components/Project/ProjectSwitcherPalette"),
  (m) => m.ProjectSwitcherPalette
);
export const preloadProjectSwitcherPalette = LazyProjectSwitcherPalette.preload;

// Carries the emoji picker (and frimousse) — only mounted once the pill's
// context menu asks for it, and preloaded on pill hover or that menu opening.
export const LazyProjectIdentityEditor = lazyWithPreload(
  () => import("./components/Project/ProjectIdentityEditor"),
  (m) => m.ProjectIdentityEditor
);
export const preloadProjectIdentityEditor = LazyProjectIdentityEditor.preload;

export const LazyGitInitDialog = lazyWithPreload(
  () => import("./components/Project/NonGitFolderDialog"),
  (m) => m.NonGitFolderDialog
);
export const preloadGitInitDialog = LazyGitInitDialog.preload;

export const LazyCloneRepoDialog = lazyWithPreload(
  () => import("./components/Project/CloneRepoDialog"),
  (m) => m.CloneRepoDialog
);
export const preloadCloneRepoDialog = LazyCloneRepoDialog.preload;

// Only a project still awaiting its clone draws it (#16352).
export const LazyProjectCloneView = lazyWithPreload(
  () => import("./components/Project/ProjectCloneView"),
  (m) => m.ProjectCloneView
);

export const LazyCreateProjectFolderDialog = lazyWithPreload(
  () => import("./components/Project/CreateProjectFolderDialog"),
  (m) => m.CreateProjectFolderDialog
);
export const preloadCreateProjectFolderDialog = LazyCreateProjectFolderDialog.preload;

export const LazyProjectGroupDialogs = lazy(() =>
  import("./components/Project/ProjectGroupMenus").then((m) => ({
    default: m.ProjectGroupDialogs,
  }))
);

export const LazyThemePalette = lazyWithPreload(
  () => import("./components/ThemePalette/ThemePalette"),
  (m) => m.ThemePalette
);
export const preloadThemePalette = LazyThemePalette.preload;
export const LazyResumeSessionsPalette = lazy(() =>
  import("./components/Terminal/ResumeSessionsPalette").then((m) => ({
    default: m.ResumeSessionsPalette,
  }))
);

export const LazyRecentDictationsPalette = lazy(() =>
  import("./components/Terminal/RecentDictationsPalette").then((m) => ({
    default: m.RecentDictationsPalette,
  }))
);

export const LazyLogLevelPalette = lazyWithPreload(
  () => import("./components/LogLevelPalette/LogLevelPalette"),
  (m) => m.LogLevelPalette
);
export const preloadLogLevelPalette = LazyLogLevelPalette.preload;

export const LazyShortcutReferenceDialog = lazyWithPreload(
  () => import("./components/KeyboardShortcuts/ShortcutReferenceDialog"),
  (m) => m.ShortcutReferenceDialog
);
export const preloadShortcutReferenceDialog = LazyShortcutReferenceDialog.preload;

export const LazyPluginManagerView = lazyWithPreload(
  () => import("./components/Plugin/PluginManagerView"),
  (m) => m.PluginManagerView
);
export const preloadPluginManagerView = LazyPluginManagerView.preload;

export const LazyOnboardingFlow = lazyWithPreload(
  () => import("./components/Onboarding/OnboardingFlow"),
  (m) => m.OnboardingFlow
);
export const preloadOnboardingFlow = LazyOnboardingFlow.preload;

export const LazyGettingStartedChecklist = lazyWithPreload(
  () => import("./components/Onboarding/GettingStartedChecklist"),
  (m) => m.GettingStartedChecklist
);
export const preloadGettingStartedChecklist = LazyGettingStartedChecklist.preload;

export const LazyPanelDialogHost = lazyWithPreload(
  () => import("./components/Panel/PanelDialogHost"),
  (m) => m.PanelDialogHost
);
export const preloadPanelDialogHost = LazyPanelDialogHost.preload;

export const LazyMcpConfirmDialog = lazyWithPreload(
  () => import("./components/McpConfirmDialog"),
  (m) => m.McpConfirmDialog
);
export const preloadMcpConfirmDialog = LazyMcpConfirmDialog.preload;

export const LazyPluginConfirmDialog = lazyWithPreload(
  () => import("./components/Plugin/PluginConfirmDialog"),
  (m) => m.PluginConfirmDialog
);
export const preloadPluginConfirmDialog = LazyPluginConfirmDialog.preload;

export const LazyLayoutApplyConfirmDialog = lazy(() =>
  import("./components/Layout/LayoutApplyConfirmDialog").then((m) => ({
    default: m.LayoutApplyConfirmDialog,
  }))
);

export const LazyScheduleRunConfirmDialog = lazy(() =>
  import("./components/Schedules/ScheduleRunConfirmDialog").then((m) => ({
    default: m.ScheduleRunConfirmDialog,
  }))
);

export const LazyGlobalAssistantReplaceConfirmDialog = lazy(() =>
  import("./components/HelpPanel/GlobalAssistantReplaceConfirmDialog").then((m) => ({
    default: m.GlobalAssistantReplaceConfirmDialog,
  }))
);

export const LazyGlobalAssistantResumeConfirmDialog = lazy(() =>
  import("./components/HelpPanel/GlobalAssistantResumeConfirmDialog").then((m) => ({
    default: m.GlobalAssistantResumeConfirmDialog,
  }))
);

export const LazyKeptConversationsDialog = lazy(() =>
  import("./components/HelpPanel/KeptConversationsDialog").then((m) => ({
    default: m.KeptConversationsDialog,
  }))
);

export const LazyRecipeRunConfirmDialog = lazy(() =>
  import("./components/TerminalRecipe/RecipeRunConfirmDialog").then((m) => ({
    default: m.RecipeRunConfirmDialog,
  }))
);

export const LazyPluginArchiveInstallConfirmDialog = lazy(() =>
  import("./components/Plugin/PluginArchiveInstallConfirmDialog").then((m) => ({
    default: m.PluginArchiveInstallConfirmDialog,
  }))
);

export const LazyPluginMcpConfirmDialog = lazyWithPreload(
  () => import("./components/Plugin/PluginMcpConfirmDialog"),
  (m) => m.PluginMcpConfirmDialog
);
export const preloadPluginMcpConfirmDialog = LazyPluginMcpConfirmDialog.preload;

export const LazyPluginQuickPickDialog = lazy(() =>
  import("./components/Plugin/PluginQuickPickDialog").then((m) => ({
    default: m.PluginQuickPickDialog,
  }))
);
export const LazyPluginSendToAgentDialog = lazy(() =>
  import("./components/Plugin/PluginSendToAgentDialog").then((m) => ({
    default: m.PluginSendToAgentDialog,
  }))
);
export const LazyPluginInputBoxDialog = lazy(() =>
  import("./components/Plugin/PluginInputBoxDialog").then((m) => ({
    default: m.PluginInputBoxDialog,
  }))
);
export const LazyPluginConfirmPromptDialog = lazy(() =>
  import("./components/Plugin/PluginConfirmPromptDialog").then((m) => ({
    default: m.PluginConfirmPromptDialog,
  }))
);
export const LazyPluginRunRecipeDialog = lazy(() =>
  import("./components/Plugin/PluginRunRecipeDialog").then((m) => ({
    default: m.PluginRunRecipeDialog,
  }))
);
export const LazyPluginCapabilityConfirmDialog = lazyWithPreload(
  () => import("./components/Plugin/PluginCapabilityConfirmDialog"),
  (m) => m.PluginCapabilityConfirmDialog
);
export const preloadPluginCapabilityConfirmDialog = LazyPluginCapabilityConfirmDialog.preload;

export const LazyPanelLimitConfirmDialog = lazyWithPreload(
  () => import("./components/Terminal/PanelLimitConfirmDialog"),
  (m) => m.PanelLimitConfirmDialog
);
export const preloadPanelLimitConfirmDialog = LazyPanelLimitConfirmDialog.preload;

export const LazyDiagnosticsReviewDialogHost = lazyWithPreload(
  () => import("./components/Settings/DiagnosticsReviewDialogHost"),
  (m) => m.DiagnosticsReviewDialogHost
);
export const preloadDiagnosticsReviewDialogHost = LazyDiagnosticsReviewDialogHost.preload;

// Direct file import so the host picker's chunk is loaded only where remote hosts exist.
export const LazyHostFilePickerHost = lazyWithPreload(
  () => import("./components/HostFilePicker/HostFilePickerHost"),
  (m) => m.HostFilePickerHost
);

export const LazyGitPushConfirmDialog = lazyWithPreload(
  () => import("./components/Git/GitPushConfirmDialog"),
  (m) => m.GitPushConfirmDialog
);
export const preloadGitPushConfirmDialog = LazyGitPushConfirmDialog.preload;

export const LazyGitPullRebaseConfirmDialog = lazyWithPreload(
  () => import("./components/Git/GitPullRebaseConfirmDialog"),
  (m) => m.GitPullRebaseConfirmDialog
);
export const preloadGitPullRebaseConfirmDialog = LazyGitPullRebaseConfirmDialog.preload;

export const LazyFileMutationConfirmDialog = lazyWithPreload(
  () => import("./components/Git/FileMutationConfirmDialog"),
  (m) => m.FileMutationConfirmDialog
);

export const LazyGitWorktreeOperationConfirmDialog = lazyWithPreload(
  () => import("./components/Git/GitWorktreeOperationConfirmDialog"),
  (m) => m.GitWorktreeOperationConfirmDialog
);
export const preloadGitWorktreeOperationConfirmDialog =
  LazyGitWorktreeOperationConfirmDialog.preload;

export const LazyGitForcePushConfirmDialog = lazyWithPreload(
  () => import("./components/Git/GitForcePushConfirmDialog"),
  (m) => m.GitForcePushConfirmDialog
);
export const preloadGitForcePushConfirmDialog = LazyGitForcePushConfirmDialog.preload;

export const LazyProjectSleepConfirmDialog = lazyWithPreload(
  () => import("./components/Project/ProjectSleepConfirmDialog"),
  (m) => m.ProjectSleepConfirmDialog
);

export const LazyWorktreeResourceTeardownConfirmDialog = lazyWithPreload(
  () => import("./components/Worktree/WorktreeResourceTeardownConfirmDialog"),
  (m) => m.WorktreeResourceTeardownConfirmDialog
);

export const LazyRecipeConflictDialog = lazyWithPreload(
  () => import("./components/TerminalRecipe/RecipeConflictDialog"),
  (m) => m.RecipeConflictDialog
);
export const preloadRecipeConflictDialog = LazyRecipeConflictDialog.preload;

export const LazyCrashRecoveryDialog = lazyWithPreload(
  () => import("./components/Recovery/CrashRecoveryDialog"),
  (m) => m.CrashRecoveryDialog
);
export const preloadCrashRecoveryDialog = LazyCrashRecoveryDialog.preload;

export const loadMotionFeatures = () => import("./lib/motionFeatures").then((mod) => mod.default);
