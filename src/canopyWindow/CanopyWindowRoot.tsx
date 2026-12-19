import { useEffect } from "react";
import { AccessibilityAnnouncer } from "@/components/Accessibility/AccessibilityAnnouncer";
import { CanopyView } from "@/components/Canopy/CanopyView";
import { DecisionsAttentionHost } from "@/components/Decisions/DecisionsAttentionHost";
import { DecisionQuestionHost } from "@/components/Decisions/DecisionQuestionHost";
import { DecisionsInboxHost } from "@/components/Decisions/DecisionsInboxHost";
import type { InboxTerminal } from "@/components/Decisions/DecisionsInboxDialog";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installHostProjectsLoader } from "@/components/Hosts/installHostProjectsLoader";
import { VoiceRecordingAnnouncer } from "@/components/Terminal/VoiceRecordingAnnouncer";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useCanopyDoubleShift } from "@/hooks/app/useCanopyDoubleShift";
import { useCanopySnapshotSync } from "@/hooks/app/useCanopySnapshotSync";
import { usePluginAgents } from "@/hooks/usePluginAgents";
import { usePluginIcons } from "@/hooks/usePluginIcons";
import { useAppThemeConfig } from "@/hooks/useAppThemeConfig";
import { useTerminalConfig } from "@/hooks/useTerminalConfig";
import { keybindingService } from "@/services/KeybindingService";
import { initKeybindingOverridesSync } from "@/services/keybindingOverridesSync";
import { initTerminalConfigSync } from "@/services/terminalConfigSync";
import { startCanopyTrashReviewListener } from "@/store/canopyTrashReviewStore";
import { setupFleetSnapshotListeners } from "@/store/fleetSnapshotStore";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { usePluginHostedViewsStore } from "@/store/pluginHostedViewsStore";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import { CANOPY_WINDOW_FRAME } from "./canopyWindowFrame";
import { CanopyPluginSupport } from "./CanopyPluginSupport";
import { returnToLastProjectWindow, startCanopyWindowKeys } from "./canopyWindowKeys";

/** The inbox's Go to terminal: this computer's terminal, in the window that has its project. */
function goToInboxTerminal({ terminalId, projectId }: InboxTerminal): void {
  CANOPY_WINDOW_FRAME.goToRun?.({
    place: { hostId: null, runId: terminalId, workspaceId: projectId },
    newWindow: false,
  });
}

/**
 * The Canopy window's whole renderer: the inbox and only what it reads, with
 * none of the project shell. Everything started here stops with it, so a hot
 * reload or StrictMode's second mount leaves one of each.
 */
export function CanopyWindowRoot() {
  useAppThemeConfig();
  useTerminalConfig();
  useCanopySnapshotSync();
  // Double-Shift goes back to a project window from here, as Canopy's key does.
  useCanopyDoubleShift(returnToLastProjectWindow);
  // A plugin agent's run draws its own mark only with the agent's registry
  // entry and the plugin's SVG both here, hosted view or not (#18433).
  usePluginAgents();
  usePluginIcons();
  const offersPluginViews = usePluginHostedViewsStore(
    (state) => state.views?.some((view) => view.location === "canopy") ?? false
  );
  useEffect(() => {
    const stops = [
      initTerminalConfigSync(),
      initKeybindingOverridesSync(),
      setupFleetSnapshotListeners(),
      installHostProjectsLoader(),
      startCanopyWindowKeys(),
      // The global Assistant's Trash reviews are shown here, in the inbox (#18494).
      startCanopyTrashReviewListener(),
    ];
    // Project and scratch names label the rows; both stores follow their own pushes.
    safeFireAndForget(useProjectStore.getState().loadProjects(), {
      context: "Reading the projects Canopy lists",
    });
    safeFireAndForget(useScratchStore.getState().loadScratches(), {
      context: "Reading the scratches Canopy lists",
    });
    safeFireAndForget(keybindingService.loadOverrides(), {
      context: "Reading the shortcuts Canopy shows",
    });
    // Its toasts keep the quiet hours and off switch the user set.
    safeFireAndForget(useNotificationSettingsStore.getState().hydrate(), {
      context: "Reading the notification settings",
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, []);
  return (
    <TooltipProvider>
      <div className="h-screen w-screen overflow-hidden bg-surface-dialog">
        <ErrorBoundary variant="fullscreen" componentName="CanopyWindow">
          <CanopyView frame={CANOPY_WINDOW_FRAME} />
        </ErrorBoundary>
      </div>
      {/* A run's notice opens the answers that need a person here, in the
          inbox (#18048) or, for one it can't list, the attention list, rather
          than sending the user to find its pane's chip in a project window. */}
      <DecisionsInboxHost navigateToTerminal={goToInboxTerminal} />
      <DecisionsAttentionHost />
      <DecisionQuestionHost />
      <Toaster standalone />
      <AccessibilityAnnouncer />
      {/* Why the dictation key started nothing, or what it did, is said here. */}
      <VoiceRecordingAnnouncer />
      {offersPluginViews && <CanopyPluginSupport />}
    </TooltipProvider>
  );
}
