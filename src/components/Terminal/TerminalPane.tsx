import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
} from "react";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { PaneState } from "@/components/ui/PaneState";
import { useShallow } from "zustand/react/shallow";
import { Plug, RefreshCw, Hourglass, Folders, XCircle } from "lucide-react";
import { Spinner } from "@/components/ui/Spinner";
import { SkeletonHint } from "@/components/ui/Skeleton";
import { useDohertyGate } from "@/hooks/useDeferredLoading";
import type {
  TerminalRestartError,
  SpawnError,
  TerminalReconnectError,
  TerminalScrollbackRestoreError,
  PersistableFlowStatus,
} from "@/types";
import { cn } from "@/lib/utils";
import { isMac } from "@/lib/platform";
import { reportCanopySent } from "@/lib/canopySeen";
import { buildTerminalSendPayload } from "@/lib/terminalInput";
import { canPanelTakeFind } from "@/lib/findInPanel";
import { BANNER_ENTER_DURATION, BANNER_EXIT_DURATION } from "@/lib/animationUtils";
import { XtermAdapter } from "./XtermAdapter";
import { ArtifactOverlayGate } from "./ArtifactOverlayGate";
import { LazyTerminalSearchBar } from "./LazyTerminalSearchBar";
import { focusPaneSearchInput } from "./paneSearchFocus";
import { targetOwnsCopy } from "./terminalCopyKey";
import { TerminalScrollIndicator } from "./TerminalScrollIndicator";
import { TerminalChipRow } from "./TerminalChipRow";
import { useGridScrollRoot } from "./GridScrollRootContext";
import { useUnmountVisibilityCleanup } from "./useUnmountVisibilityCleanup";
import { useTerminalVisibilityObserver } from "./useTerminalVisibilityObserver";
import { FleetDraftingPill } from "@/components/Fleet/FleetDraftingPill";
import { FleetRawInputNotice } from "@/components/Fleet/FleetRawInputNotice";
import { TerminalRestartStatusBanner } from "./TerminalRestartStatusBanner";
import { FindCodexSessionAction } from "./FindCodexSessionAction";
import {
  dismissAgentResumeOffer,
  resumeFromAgentEndOffer,
  startNewAfterRefusedResume,
} from "@/services/terminal/agentEndRecovery";
import { RestoreRecoveryGate } from "./RestoreRecoveryGate";
import { MemoryPressureGate } from "./MemoryPressureGate";
import { DriveLeaseGate } from "./DriveLeaseGate";
import { InlineStatusBanner, PaneBannerSurfaceContext } from "./InlineStatusBanner";
import { useDockBlockedState } from "@/components/Layout/useDockBlockedState";
import { getVisibleTabbableElements, restoreFocusTo } from "@/lib/accessibility";
import { PluginKindSetupStrip } from "@/components/Plugin/PluginSetupStrip";
import { useForceResumeCycleWatchdog } from "@/hooks/terminal/useForceResumeCycleWatchdog";
import { useContextInjection } from "@/hooks/useContextInjection";
import { getRestartBannerVariant } from "./restartStatus";
import { PresetSwitchRefusedBanner } from "./PresetSwitchRefusedBanner";
import { TerminalErrorBanner } from "./TerminalErrorBanner";
import { SpawnErrorBanner } from "./SpawnErrorBanner";
import { ReconnectErrorBanner } from "./ReconnectErrorBanner";
import { ScrollbackRestoreErrorBanner } from "./ScrollbackRestoreErrorBanner";
import { TerminalSubmitStatusBanner } from "./TerminalSubmitStatusBanner";
import { useTerminalSubmitStatus } from "./useTerminalSubmitStatus";
import { TerminalAttachErrorBanner } from "./TerminalAttachErrorBanner";
import { isAttachedProcessRunning } from "./attachedProcessRunning";
import { useShouldSuppressLocalError } from "@/components/Recovery/useShouldSuppressLocalError";
import { UpdateCwdDialogGate } from "./UpdateCwdDialogGate";
import { CompactErrorList } from "../Errors/CompactErrorList";
import { TerminalScratchpad } from "./TerminalScratchpad";
import { isScratchpadElement } from "@/lib/terminalScratchpad";
import { ContentPanel } from "@/components/Panel";
import { useWorktreeStore } from "@/hooks/useWorktreeStore";
import { useIsDragging } from "@/components/DragDrop";
import { MissingCliGate } from "./MissingCliGate";
import { useCliAvailabilityStore } from "@/store/cliAvailabilityStore";
import {
  launchDespiteMemoryPressure,
  panelHoldKey,
  useMemoryPressureWaitStore,
} from "@/store/memoryPressureWaitStore";
import { useDriveLeaseWaitStore } from "@/store/driveLeaseWaitStore";
import { prepareUserClose } from "@/services/terminal/panelCloseHistory";
import type { AgentCliDetail } from "@shared/types/ipc";
import {
  useErrorStore,
  usePanelStore,
  getTerminalRefreshTier,
  useTerminalInputStore,
} from "@/store";
import { selectHomeFocusTarget } from "@/store/terminalInputStore";
import { useFleetArmingStore, isFleetArmEligible } from "@/store/fleetArmingStore";
import { useFleetMembership } from "./hooks/useFleetMembership";
import { selectMicNoticeForPanel, useVoiceRecordingStore } from "@/store/voiceRecordingStore";
import { useTerminalLogic } from "@/hooks/useTerminalLogic";
import { errorsClient } from "@/clients";
import type { AgentState } from "@/types";
import { isBuiltInAgentId } from "@shared/config/agentIds";
import type { AgentId } from "@shared/types/agent";
import {
  load as loadTerminalService,
  peek as peekTerminalService,
  with as withTerminalService,
} from "@/services/terminal/terminalInstanceServiceAccessor";
import { notifyWorktreeTerminalAttached } from "@/services/terminal/worktreeRevealCoordinator";
import { actionService } from "@/services/ActionService";
import {
  buildMissingCliContinueArgs,
  missingCliContinueScheduledRun,
  buildMissingCliRelaunchOptions,
} from "@/utils/missingCliGate";
import { InputTracker } from "@/services/clearCommandDetection";
import { getAgentConfig, getMergedPresets } from "@/config/agents";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { terminalClient } from "@/clients";
import type { HybridInputBarHandle } from "./HybridInputBar";
const LazyHybridInputBar = lazy(() =>
  import("./HybridInputBar").then((m) => ({ default: m.HybridInputBar }))
);
import {
  getTerminalClickTarget,
  isLikelyAtSynthesizedPointer,
  resolveTerminalPaneFocus,
  shouldShowHybridInputBar,
  shouldSuppressUnfocusedClick,
  type TerminalFocusTarget,
} from "./terminalFocus";
import { decideChromeAction } from "./multiSelectGestures";
import { registerPanelFocusHandler } from "@/components/Panel/panelFocusRegistry";
import { submitPaneComposerText } from "./submitComposerText";
import { paneComposerHold } from "./paneComposerHold";
import { HeldComposerSendRow } from "./HeldComposerSend";
import { useHeldComposerSendStore } from "@/store/heldComposerSendStore";
import {
  captureFocusEpoch,
  holdPaneFocus,
  isFocusEpochCurrent,
  paneSurfaceHoldingFocus,
  requestPaneFocus,
  requestedForDictation,
  requestedPaneSurface,
} from "./paneFocusRequest";
import { deriveTerminalChrome, type TerminalChromeDescriptor } from "@/utils/terminalChrome";
import { isPtyPanel } from "@shared/types/panel";
import { useSessionLostBanner } from "./useSessionLostBanner";
import { useWorktreeMoveBanner, resolveWorktreeMoveRoute } from "./useWorktreeMoveBanner";
import { useTerminalInputBlock } from "@/hooks/useHostConnection";
import {
  ControlConfirmedBanner,
  TerminalInputBlockBanner,
  usePaneInputNotice,
} from "./TerminalInputBlockBanner";
import { WorktreeMoveBanner } from "./WorktreeMoveBanner";
import { AgentAltScreenBanner } from "./AgentAltScreenBanner";
import { altScreenNoticeAgentId, useAgentAltScreenBanner } from "./useAgentAltScreenBanner";
import { CanopyPaneOffer, useCanopyPaneOffer } from "@/components/Canopy/CanopyPaneOffer";
import { RelayDeployBanner } from "./RelayDeployBanner";
import { RelayUpdateBanner } from "./RelayUpdateBanner";
import { RelayRemovalBanner, describeRelayRemoval } from "./RelayRemovalBanner";
import { useRelayRemoval } from "./useRelayRemoval";
import {
  isDecisionsDeployTerminalId,
  isDecisionsRemoveTerminalId,
  isDecisionsUpdateTerminalId,
} from "@shared/config/terminalScreenPersistence";
import { VoiceMicNoticeBanner } from "./VoiceMicNoticeBanner";
import type { TerminalRuntimeIdentity } from "@shared/types/panel";

import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PERSON_WRITER } from "@shared/utils/terminalInputWriter";

export type {};

/**
 * Live selection/focus state of a pane's xterm, for `resolveTerminalPaneFocus`.
 * Ownership is measured against `hostElement` — the xterm host specifically,
 * not the pane container, which also holds the input bar and toolbar.
 */
function readXtermSelectionState(id: string): {
  hasSelection: boolean;
  xtermOwnsDomFocus: boolean;
} {
  const managed = peekTerminalService()?.get(id) ?? null;
  if (!managed) return { hasSelection: false, xtermOwnsDomFocus: false };
  return {
    hasSelection: managed.terminal.hasSelection(),
    xtermOwnsDomFocus: managed.hostElement.contains(document.activeElement),
  };
}

export interface BannerSlotProps {
  visible: boolean;
  children: React.ReactNode;
}

/**
 * Wraps a pane banner. Its height snaps rather than animating: every frame of a
 * height transition resizes the terminal beneath it, which resizes the PTY and
 * makes an agent's TUI redraw mid-animation. Only opacity fades, and the slot
 * holds its height through the exit fade so the terminal moves once, at the
 * end. Caches the last visible children through that window so the fade has
 * content to show. Inside it, banners take the pane layout and status surface
 * (`PaneBannerSurfaceContext`).
 */
export function BannerSlot({ visible, children }: BannerSlotProps) {
  const [isVisible, setIsVisible] = useState(visible);
  const [renderChildren, setRenderChildren] = useState(visible);
  const [cachedChildren, setCachedChildren] = useState<React.ReactNode>(visible ? children : null);
  const exitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const entryFrameRef = useRef<number | null>(null);
  const hasMountedRef = useRef(false);
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (visible) {
      setCachedChildren(children);
    }
  }, [visible, children]);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }

    if (visible) {
      if (exitTimeoutRef.current !== null) {
        clearTimeout(exitTimeoutRef.current);
        exitTimeoutRef.current = null;
      }
      setRenderChildren(true);
      setIsVisible(false);
      if (entryFrameRef.current !== null) {
        cancelAnimationFrame(entryFrameRef.current);
      }
      entryFrameRef.current = requestAnimationFrame(() => {
        entryFrameRef.current = null;
        setIsVisible(true);
      });
      return;
    }

    if (entryFrameRef.current !== null) {
      cancelAnimationFrame(entryFrameRef.current);
      entryFrameRef.current = null;
    }
    // A notice leaving with the keyboard in it hands focus on before it fades,
    // to the next notice in the pane or the pane itself, and goes inert, so a
    // second key press never lands on a banner that is already gone.
    const slot = slotRef.current;
    if (slot?.contains(document.activeElement)) {
      const stack = slot.closest<HTMLElement>("[data-pane-banners]");
      const next = stack
        ? getVisibleTabbableElements(stack).find((el) => !slot.contains(el))
        : undefined;
      restoreFocusTo(next, slot.closest<HTMLElement>("[data-panel-id]"));
    }
    setIsVisible(false);
    if (exitTimeoutRef.current !== null) {
      clearTimeout(exitTimeoutRef.current);
    }
    exitTimeoutRef.current = setTimeout(() => {
      exitTimeoutRef.current = null;
      setRenderChildren(false);
    }, BANNER_EXIT_DURATION);
  }, [visible]);

  useEffect(
    () => () => {
      if (exitTimeoutRef.current !== null) {
        clearTimeout(exitTimeoutRef.current);
        exitTimeoutRef.current = null;
      }
      if (entryFrameRef.current !== null) {
        cancelAnimationFrame(entryFrameRef.current);
        entryFrameRef.current = null;
      }
    },
    []
  );

  if (!renderChildren) {
    return null;
  }

  return (
    <div
      ref={slotRef}
      inert={!isVisible || undefined}
      className={cn(
        "banner-slot shrink-0 transition-[opacity] reduce-motion:transition-none",
        isVisible
          ? "opacity-100 ease-[var(--ease-snappy)]"
          : "opacity-0 ease-[var(--ease-exit)] pointer-events-none"
      )}
      style={{
        transitionDuration:
          typeof document !== "undefined" &&
          document.body.getAttribute("data-performance-mode") === "true"
            ? "0ms"
            : `${isVisible ? BANNER_ENTER_DURATION : BANNER_EXIT_DURATION}ms`,
      }}
    >
      <PaneBannerSurfaceContext value={true}>
        {visible ? children : cachedChildren}
      </PaneBannerSurfaceContext>
    </div>
  );
}

/** Veils the terminal while the PTY host is down; says so while it reconnects. */
export function TerminalBackendOverlay({ recovering }: { recovering: boolean }) {
  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center bg-scrim-strong backdrop-blur-sm"
      aria-hidden={recovering ? undefined : "true"}
      role={recovering ? "status" : undefined}
      aria-live={recovering ? "polite" : undefined}
    >
      {/* On its own surface: the scrim's tone flips with the theme, so no text
          colour reads on it in both polarities. */}
      {recovering && (
        <div className="flex flex-col items-center gap-3 rounded-[var(--radius-lg)] border border-border-default bg-surface-panel-elevated px-6 py-4 font-sans">
          <Spinner size="xl" className="text-text-secondary" />
          <p className="text-sm text-text-secondary">Reconnecting…</p>
        </div>
      )}
    </div>
  );
}

export function TerminalStartupPlaceholder({
  agentId,
  onCancel,
}: {
  agentId?: string;
  onCancel?: () => void;
}) {
  const agentName = agentId ? getAgentConfig(agentId)?.name : undefined;
  const label = agentName ? `Starting ${agentName}…` : "Starting terminal…";
  // Doherty gate: typical PTY spawns resolve well under the 400ms threshold,
  // so the common case is no spinner at all — only slow or queued spawns
  // surface one. Mirrors PaneLoadingState.
  const showSpinner = useDohertyGate(true);

  return (
    <div className="relative flex flex-1 min-h-0 w-full flex-col items-center justify-center bg-surface-canvas px-4">
      {/* The phase's one announcer, outside any aria-busy subtree so it is heard,
          and the only place the phase reaches AT: the hint below keeps its own
          generic copy instead of repeating the caption. */}
      <span className="sr-only" role="status" aria-atomic="true">
        {showSpinner ? label : ""}
      </span>
      <div className="flex max-w-[28ch] flex-col items-center gap-3 text-center">
        {/* Spinner + visible caption gated by the Doherty threshold. The
            caption is aria-hidden — the status node above announces it. */}
        {showSpinner && (
          <>
            <Spinner size="xl" className="text-text-secondary" />
            <p aria-hidden="true" className="text-sm text-text-secondary break-words">
              {label}
            </p>
          </>
        )}
      </div>

      <SkeletonHint
        className="absolute bottom-8 inset-x-4 flex justify-center pointer-events-auto"
        onCancel={onCancel}
      />
    </div>
  );
}

export interface ActivityState {
  headline: string;
  status: "working" | "waiting" | "success" | "failure";
  type: "interactive" | "background" | "idle";
}

export interface TerminalPaneProps {
  id: string;
  title: string;
  /** Launch hint — the agent this terminal was launched to run, if any. */
  agentId?: string;
  /** Runtime-detected agent identity (cleared on agent exit). Drives panel chrome (icons, badges). */
  detectedAgentId?: AgentId;
  runtimeIdentity?: TerminalRuntimeIdentity;
  chrome?: TerminalChromeDescriptor;
  /** Sticky flag: has an agent ever been live-detected. Drives the chrome demotion rule. */
  everDetectedAgent?: boolean;
  agentPresetId?: string;
  presetColor?: string;
  worktreeId?: string;
  cwd: string;
  isFocused: boolean;
  isMaximized?: boolean;
  agentState?: AgentState;
  activity?: ActivityState | null;
  lastCommand?: string;
  flowStatus?: PersistableFlowStatus;
  onFocus: () => void;
  onClose: (force?: boolean) => void;
  onToggleMaximize?: () => void;
  onTitleChange?: (newTitle: string) => void;
  onMinimize?: () => void;
  onRestore?: () => void;
  showRestoreControl?: boolean;
  location?: "grid" | "dock";
  restartKey?: number;
  restartError?: TerminalRestartError;
  reconnectError?: TerminalReconnectError;
  spawnError?: SpawnError;
  scrollbackRestoreError?: TerminalScrollbackRestoreError;
  /** Renderer attach failure (#11776) — the pane cannot paint at all. */
  attachError?: string;
  isMultiPanelGrid?: boolean;
  detectedProcessId?: string;
  // Fleet scope render-time override: force-locks input without mutating the
  // stored TerminalInstance.isInputLocked flag.
  isInputLocked?: boolean;
  // Tab support
  tabs?: import("@/components/Panel/TabButton").TabInfo[];
  onTabClick?: (tabId: string) => void;
  onTabClose?: (tabId: string) => void;
  onTabRename?: (tabId: string, newTitle: string) => void;
  onAddTab?: () => void;
}

function TerminalPaneComponent({
  id,
  title,
  agentId,
  detectedAgentId,
  runtimeIdentity,
  chrome: chromeProp,
  everDetectedAgent,
  agentPresetId,
  presetColor,
  worktreeId,
  cwd,
  isFocused,
  isMaximized,
  agentState,
  activity,
  lastCommand,
  flowStatus,
  onFocus,
  onClose,
  onToggleMaximize,
  onTitleChange,
  onMinimize,
  onRestore,
  showRestoreControl,
  location = "grid",
  restartKey = 0,
  restartError,
  reconnectError,
  spawnError,
  scrollbackRestoreError,
  attachError,
  isMultiPanelGrid = true,
  detectedProcessId,
  isInputLocked: isInputLockedOverride,
  tabs,
  onTabClick,
  onTabClose,
  onTabRename,
  onAddTab,
}: TerminalPaneProps) {
  "use memo";
  const containerRef = useRef<HTMLDivElement>(null);
  const prevFocusedRef = useRef(isFocused);
  const [justFocusedUntil, setJustFocusedUntil] = useState(0);
  const inputBarRef = useRef<HybridInputBarHandle>(null);
  const [dismissedRestartPrompt, setDismissedRestartPrompt] = useState(false);
  // Note: the lost-session acknowledgement is deliberately NOT component state.
  // A worktree switch drops this pane from the grid entirely, so local state
  // couldn't survive it — dismissal clears `sessionLostOnRestore` in the panel
  // store instead (issue #11589). It stays independent of
  // `dismissedRestartPrompt` either way, so acknowledging a lost session still
  // never suppresses a later exit-error banner (issue #10823).
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  // The surface that held the keyboard when search opened, for its close. Kept
  // with its pane id: a tab switch reuses this component for another terminal.
  const searchReturnRef = useRef<{ paneId: string; surface: TerminalFocusTarget | null } | null>(
    null
  );
  const [isUpdateCwdOpen, setIsUpdateCwdOpen] = useState(false);
  const [isAutoRestarting, setIsAutoRestarting] = useState(false);
  const autoRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoRestartAttemptRef = useRef(0);
  const processStartTimeRef = useRef<number>(0);
  const [inputTracker] = useState(() => new InputTracker());

  useEffect(() => {
    if (isFocused && !prevFocusedRef.current) {
      setJustFocusedUntil(performance.now() + 250);
    }
    prevFocusedRef.current = isFocused;
  }, [isFocused]);

  // Cancel pending auto-restart timer on unmount
  useEffect(() => {
    return () => {
      if (autoRestartTimerRef.current !== null) {
        clearTimeout(autoRestartTimerRef.current);
        autoRestartTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setDismissedRestartPrompt(false);
    inputTracker.reset();
    // Track process start time on each restart for backoff stability window
    processStartTimeRef.current = Date.now();
  }, [restartKey, inputTracker]);

  // Half-typed input and a restart backoff belong to the terminal they came
  // from, not to the tab the pane shows next (#16878).
  useEffect(() => {
    inputTracker.reset();
    autoRestartAttemptRef.current = 0;
  }, [id, inputTracker]);

  const updateVisibility = usePanelStore((state) => state.updateVisibility);
  const getTerminal = usePanelStore((state) => state.getTerminal);
  const restartTerminal = usePanelStore((state) => state.restartTerminal);
  const trashPanel = usePanelStore((state) => state.trashPanel);
  const setFocused = usePanelStore((state) => state.setFocused);
  const updateLastCommand = usePanelStore((state) => state.updateLastCommand);
  const addPanel = usePanelStore((state) => state.addPanel);
  const removePanel = usePanelStore((state) => state.removePanel);
  const backendStatus = usePanelStore((state) => state.backendStatus);
  const clearReconnectError = usePanelStore((state) => state.clearReconnectError);
  const clearScrollbackRestoreError = usePanelStore((state) => state.clearScrollbackRestoreError);
  const sessionLostBanner = useSessionLostBanner(id);
  const agentResumeOffer = usePanelStore((state) => {
    const panel = state.panelsById[id];
    return panel && isPtyPanel(panel) ? panel.agentResumeOffer : undefined;
  });
  const presetSwitchRefused = usePanelStore((state) => {
    const panel = state.panelsById[id];
    return panel !== undefined && isPtyPanel(panel) && panel.presetSwitchResume?.refused === true;
  });

  const cliDetails = useCliAvailabilityStore((state) => state.details);
  const getPanelCliDetail = (): AgentCliDetail | undefined => {
    if (!agentId) return undefined;
    return cliDetails[agentId];
  };

  /**
   * "Run anyway" — spawn the command the gate captured, on the user's word.
   * Goes straight to `addPanel` precisely because that skips the probe: the
   * whole point is overriding a verdict the user believes is wrong (an alias,
   * a wrapper, a version-manager shim, a false-negative probe).
   */
  const runMissingCliAnyway = () => {
    const panel = usePanelStore.getState().panelsById[id];
    if (!panel || !isPtyPanel(panel)) return;
    const options = buildMissingCliRelaunchOptions(panel);
    if (!options) return;

    removePanel(id);
    // The notes belong to the pane the user was looking at; the launch that
    // replaces it takes them over (#12835). It replays the gate's command, so
    // the launch's first prompt goes with it (#14592).
    void addPanel({ ...options, scratchpad: panel.scratchpad, launchPrompt: panel.firstPrompt });
  };

  /**
   * Re-check found the CLI — continue the original launch through the launcher
   * rather than replaying the captured command. The gate's command was resolved
   * while the CLI was unavailable, so it fell back to the bare registry name;
   * re-dispatching re-resolves it against the freshly probed path, which is the
   * whole reason the binary is now reachable. It also re-runs the gate check,
   * so a state that flipped back lands on a gate instead of a failed spawn.
   */
  const continueMissingCliLaunch = () => {
    const panel = usePanelStore.getState().panelsById[id];
    if (!panel || !isPtyPanel(panel)) return;
    const args = buildMissingCliContinueArgs(panel);
    if (!args) return;
    const scheduledRun = missingCliContinueScheduledRun(panel);

    removePanel(id);
    const scratchpad = panel.scratchpad;
    void actionService
      .dispatch("agent.launch", args, { source: "user", ...(scheduledRun && { scheduledRun }) })
      .then((result) => {
        if (!scratchpad || !result.ok) return;
        const launched: unknown = result.result;
        if (typeof launched !== "object" || launched === null || !("terminalId" in launched))
          return;
        const launchedId = launched.terminalId;
        if (typeof launchedId === "string" && launchedId) {
          usePanelStore.getState().seedScratchpad(launchedId, scratchpad);
        }
      });
  };

  // Fleet arming store for multi-select gestures. Selection treatment is
  // identical to focus: a pane is "selected" any time it's armed. A
  // single-armed pane lights up the same way as a focused unarmed pane,
  // so the visual rule is just "bright header = part of the active set".
  // The fleet ribbon (which only mounts at size>=2) tells the user when
  // typing actually broadcasts.
  const { isArmed, isFleetComposing } = useFleetMembership(id);
  const isSelected = isArmed;
  // A "follower" is any armed pane that isn't currently the focused/origin
  // pane while the fleet is broadcasting (size >= 2). The follower stripe
  // is suppressed on a single-armed seed selection because nothing fans out
  // until a second pane joins.
  const isFleetFollower = isFleetComposing && !isFocused;
  const isFleetPrimary = isFleetComposing && isFocused;

  // Consolidate terminal state selectors to avoid multiple scans and ensure consistent snapshots
  const terminalState = usePanelStore(
    useShallow((state) => {
      const terminal = state.panelsById[id];
      const pty = terminal && isPtyPanel(terminal) ? terminal : undefined;
      return {
        isInputLocked: pty?.isInputLocked ?? false,
        stateChangeTrigger: pty?.stateChangeTrigger,
        isRestarting: pty?.isRestarting ?? false,
        exitBehavior: pty?.exitBehavior,
        sessionPreservingExit: pty?.sessionPreservingExit === true,
        isTrashedOrRemoved: terminal?.location === "trash" || terminal === undefined,
        spawnStatus: pty?.spawnStatus,
        // Only a stop matters here; the flow statuses behind the rest change
        // every frame a streaming agent writes, and would repaint the pane.
        runtimeStopped: pty?.runtimeStatus === "exited" || pty?.runtimeStatus === "error",
        eagerAttach: pty?.eagerAttach ?? false,
        isHeldForRecovery: pty?.restoreRecovery !== undefined,
      };
    })
  );

  const {
    isInputLocked: storeInputLocked,
    stateChangeTrigger,
    isRestarting,
    exitBehavior,
    sessionPreservingExit,
    isTrashedOrRemoved,
    spawnStatus,
    runtimeStopped,
    eagerAttach,
    isHeldForRecovery,
  } = terminalState;
  const isHeldForMemoryPressure = useMemoryPressureWaitStore(
    (state) => state.heldPanelIds[id] === true
  );
  const isMarkedWaitingForControl = useDriveLeaseWaitStore(
    (state) => state.heldPanelIds[id] === true
  );
  const isWaitingForControl = isMarkedWaitingForControl && spawnStatus === "spawning";
  // Each hold replaces the terminal with a gate of its own, so focus, find
  // and the composer all treat them alike.
  const isHeldPane = isHeldForRecovery || isHeldForMemoryPressure || isWaitingForControl;
  // Keyboard navigation into a held pane lands on its recovery surface, which
  // has no terminal or input bar to take focus (#12434).
  const recoveryGateRef = useRef<HTMLDivElement>(null);
  // Fleet-scope mounts pass `isInputLocked: true` to render the panel as a
  // read-only broadcast view. Prop takes precedence over the stored flag so
  // unwinding scope reverts to the user-toggled lock state automatically.
  const isInputLocked = isInputLockedOverride ?? storeInputLocked;

  const isBackendDisconnected = backendStatus === "disconnected";
  const isBackendRecovering = backendStatus === "recovering";

  // Single source of truth for "the hybrid editor cannot take input": it gates
  // both the bar's `disabled` prop and focus-target resolution. Resolving focus
  // against a narrower condition would route Enter to a disabled editor.
  // Typing is held back while the host link is down or another machine
  // drives the project; the pane says why rather than swallowing keys.
  const inputBlock = useTerminalInputBlock();
  // Another screen drives: the composer shows its draft as it types, read-only.
  const followsDriver = inputBlock?.kind === "driven-elsewhere";
  // A pending host switch is the window's to explain (its progress notice);
  // a strip here would flash on every pane for a switch that lands at once.
  const paneInputBlock = inputBlock?.kind === "switching" ? null : inputBlock;
  // On its way to another host, the draft stays put rather than going to the
  // terminal being left (refused submits would otherwise clear it).
  const hostSwitchPending = inputBlock?.kind === "switching";
  const isHybridInputDisabled =
    isBackendDisconnected ||
    isBackendRecovering ||
    isInputLocked ||
    isRestarting ||
    followsDriver ||
    hostSwitchPending;
  // What an empty, unavailable composer says in place of its invitation, so a
  // locked pane does not ask for a prompt it will refuse. A driven or switching
  // composer keeps it: the driver's draft or the window's notice says why.
  const hybridInputDisabledPlaceholder =
    isBackendDisconnected || isBackendRecovering
      ? "Reconnecting…"
      : isRestarting
        ? "Restarting…"
        : isInputLocked
          ? "Input locked"
          : undefined;
  // Focus routing ignores a pending switch: it is brief and window-wide, and
  // moving the keyboard to xterm for it would leave it there once the switch
  // lands or fails, off the composer the user was in.
  const isHybridInputDisabledForFocus = isHybridInputDisabled && !hostSwitchPending;

  // Pre-audio confirmation cue. Follows the pending target rather than the
  // session's, so it also shows while a new start waits behind a session that
  // is still finishing.
  const isVoiceArming = useVoiceRecordingStore((s) => s.pendingTarget?.panelId === id);
  const voiceMicNotice = useVoiceRecordingStore((s) => selectMicNoticeForPanel(s, id));

  const hybridInputEnabled = useTerminalInputStore((state) => state.hybridInputEnabled);
  // Panel kind is always "terminal" for PTY panels; live identity is runtime chrome.
  const kind = "terminal" as const;
  // The stored kind, which for a PTY-backed plugin panel names the plugin's kind.
  const storedKind = usePanelStore((state) => state.panelsById?.[id]?.kind);
  const queueCount = usePanelStore((state) => state.commandQueueCountById[id] ?? 0);
  // Live preset color — re-derives from settings whenever the user edits a preset's color
  const presetCustomPresets = useAgentSettingsStore((s) =>
    agentId ? s.settings?.agents?.[agentId]?.customPresets : undefined
  );
  const presetCcrPresets = useCcrPresetsStore((s) =>
    agentId ? s.ccrPresetsByAgent[agentId] : undefined
  );
  const presetProjectPresets = useProjectPresetsStore((s) =>
    agentId ? s.presetsByAgent[agentId] : undefined
  );
  const livePresetColor = (() => {
    if (!agentPresetId || !agentId) return presetColor;
    const preset = getMergedPresets(
      agentId,
      presetCustomPresets,
      presetCcrPresets,
      presetProjectPresets
    ).find((f) => f.id === agentPresetId);
    return preset?.color ?? presetColor;
  })();
  const chrome =
    chromeProp && chromeProp.color === livePresetColor
      ? chromeProp
      : deriveTerminalChrome({
          kind,
          launchAgentId: agentId,
          runtimeIdentity,
          detectedAgentId,
          detectedProcessId,
          agentState,
          presetColor: livePresetColor,
        });
  const effectiveAgentId = isBuiltInAgentId(chrome.agentId) ? chrome.agentId : undefined;
  const showHybridInputBar =
    !isHeldPane &&
    shouldShowHybridInputBar({
      hasAgentIdentity: effectiveAgentId !== undefined,
      hybridInputEnabled,
      isFleetArmed: isArmed,
      // Only the two-member threshold matters here, so the pane never needs the real size.
      fleetSize: isFleetComposing ? 2 : 0,
    });

  // Below `showHybridInputBar`/`isHybridInputDisabled` because it needs both:
  // "the bar is rendered" and "the bar can take input" are different questions,
  // and delivering the move instruction has to respect the second one (#11867).
  const worktreeMoveBanner = useWorktreeMoveBanner(id, {
    route: resolveWorktreeMoveRoute({
      isHybridInputDisabled,
      hasHybridInputBar: showHybridInputBar,
      isFleetComposing,
    }),
    inputBarRef,
  });

  const pingedIdSelector = (state: ReturnType<typeof usePanelStore.getState>) =>
    state.pingedId === id;
  const isPinged = usePanelStore(pingedIdSelector);
  const wasJustSelected = isPinged && isFocused && performance.now() < justFocusedUntil;

  const terminalErrors = useErrorStore(
    useShallow((state) => state.errors.filter((e) => e.context?.terminalId === id && !e.dismissed))
  );
  const dismissError = useErrorStore((state) => state.dismissError);
  const removeError = useErrorStore((state) => state.removeError);
  const clearRetryProgress = useErrorStore((state) => state.clearRetryProgress);

  const handleCancelRetry = (errorId: string) => {
    errorsClient.cancelRetry(errorId);
    clearRetryProgress(errorId);
  };

  const { isExited, exitCode, handleExit, handleErrorRetry } = useTerminalLogic({
    id,
    removeError,
    restartKey,
  });

  const {
    showBanner: showForceResumeStall,
    isRetrying: isRetryingForceResumeStall,
    retry: retryForceResumeStall,
  } = useForceResumeCycleWatchdog(id, restartKey);

  const {
    cancel: cancelInjection,
    isInjecting,
    isPendingInjection,
    injectionStatus,
    progress: injectionProgress,
  } = useContextInjection(id);
  // Single gate across waiting → injecting so the banner doesn't flicker on
  // the phase transition; fast injections (<400ms) show nothing.
  const showInjectionBanner = useDohertyGate(isInjecting || isPendingInjection);
  const paneInputNotice = usePaneInputNotice(id, paneInputBlock);

  // Cancel auto-restart if terminal is intentionally trashed/removed
  useEffect(() => {
    if (isTrashedOrRemoved && autoRestartTimerRef.current !== null) {
      clearTimeout(autoRestartTimerRef.current);
      autoRestartTimerRef.current = null;
      setIsAutoRestarting(false);
    }
  }, [isTrashedOrRemoved]);

  // Auto-restart logic: when exitBehavior === "restart" and terminal exits (any code except 130).
  // The scheduling body reads non-reactive values (id, restartTerminal, refs) and is wrapped
  // in useEffectEvent so the React Compiler can memoize this component.
  const scheduleAutoRestart = useEffectEvent(() => {
    if (autoRestartTimerRef.current !== null) {
      clearTimeout(autoRestartTimerRef.current);
      autoRestartTimerRef.current = null;
    }

    // Reset backoff if process ran stably for > 10s
    const runDuration =
      processStartTimeRef.current > 0 ? Date.now() - processStartTimeRef.current : 0;
    if (runDuration > 10_000) {
      autoRestartAttemptRef.current = 0;
    }

    const attempt = autoRestartAttemptRef.current;
    // Exponential backoff: 250ms, 500ms, 1s, 2s, 4s, capped at 5s
    const delay = Math.min(250 * Math.pow(2, attempt), 5_000);
    autoRestartAttemptRef.current = attempt + 1;

    setIsAutoRestarting(true);

    autoRestartTimerRef.current = setTimeout(() => {
      autoRestartTimerRef.current = null;
      const currentTerminal = usePanelStore.getState().panelsById[id];
      if (
        !currentTerminal ||
        currentTerminal.location === "trash" ||
        (isPtyPanel(currentTerminal) &&
          (currentTerminal.sessionPreservingExit === true ||
            // The pane is asking whether to start new; a restart would answer it.
            currentTerminal.agentResumeOffer?.refused === true))
      ) {
        setIsAutoRestarting(false);
        return;
      }
      restartTerminal(id);
      setIsAutoRestarting(false);
    }, delay);
  });

  useEffect(() => {
    if (!isExited) return;
    if (exitBehavior !== "restart") return;
    if (exitCode === 130) return;
    if (isTrashedOrRemoved) return;
    if (isRestarting) return;
    // Sleep, hibernation, idle close and quit end the process on purpose; a
    // respawn here would outlive the teardown in a project being closed (#13841).
    if (sessionPreservingExit) return;

    scheduleAutoRestart();

    return () => {
      if (autoRestartTimerRef.current !== null) {
        clearTimeout(autoRestartTimerRef.current);
        autoRestartTimerRef.current = null;
        setIsAutoRestarting(false);
      }
    };
    // `id` re-runs it on a tab switch, so the terminal left behind takes its
    // pending restart with it, as an unmount would.
  }, [
    id,
    isExited,
    exitBehavior,
    exitCode,
    isTrashedOrRemoved,
    isRestarting,
    sessionPreservingExit,
  ]);

  const isDragging = useIsDragging();

  // Root the visibility observer at the panel grid's scroll container when this
  // pane is mounted inside the scrollable grid (#8805). Panes outside the grid
  // (dock, popout, two-pane split) fall back to the viewport root via a null
  // context value, which is the correct default for those surfaces.
  const gridScrollRoot = useGridScrollRoot();

  // Bumped by XtermAdapter the moment its async attach lands, so the observer
  // re-arms against the generation that attach just produced rather than the
  // one that happened to be current when this render's effects flushed
  // (#11445). `useReducer`'s dispatch identity is stable, so handing it
  // straight to XtermAdapter can't churn its attach effect.
  const [attachEpoch, bumpAttachEpoch] = useReducer((epoch: number) => epoch + 1, 0);

  // The pane's current agent identity, built-in or contributed: a plain shell
  // that runs `vim` or `htop` has none and is never told it is full-screen.
  const altScreenAgentId = altScreenNoticeAgentId(chrome);
  const agentAltScreenBanner = useAgentAltScreenBanner(id, altScreenAgentId, attachEpoch);

  // This mount is also what discharges the worktree-switch reveal obligation
  // (#11640): the switch's policy pass ran before React re-rendered, so its wake
  // could not paint a host that was still parked offscreen. The coordinator
  // waits for attach to settle before repainting — `onAttached` fires while
  // `isAttaching` can still be true, so it is a re-arm signal, not a paint
  // trigger. `bumpAttachEpoch` has a stable identity, so this callback's
  // identity is stable too and can't churn XtermAdapter's attach effect.
  const handleAttached = useCallback(() => {
    bumpAttachEpoch();
    notifyWorktreeTerminalAttached(id);
  }, [id]);

  useTerminalVisibilityObserver({
    id,
    restartKey,
    attachEpoch,
    isDragging,
    gridScrollRoot,
    containerRef,
    updateVisibility,
  });

  // Separate unmount cleanup — only update store visibility.
  // The service-level setVisible(false) is handled by XtermAdapter's own
  // useLayoutEffect cleanup, which has the correct attachGeneration guard.
  // Calling it here too is redundant and breaks in React StrictMode (dev),
  // where the effect's cleanup captures the same generation as the active
  // mount, bypassing the stale-generation guard and hiding the terminal.
  // The epoch re-captures the generation this mount owns without re-running the
  // cleanup itself — see the hook for why those two have to stay separate.
  useUnmountVisibilityCleanup(id, restartKey, updateVisibility, attachEpoch);

  const handleReady = useCallback(() => {}, []);

  const handleInput = useCallback(
    (data: string) => {
      const results = inputTracker.process(data);

      for (const result of results) {
        if (result.isClear) {
          const managed = peekTerminalService()?.get(id) ?? null;
          if (managed?.terminal) {
            try {
              managed.terminal.clear();
            } catch (error) {
              console.warn(`Failed to clear terminal ${id}:`, error);
            }
          }
        }

        if (result.command) {
          updateLastCommand(id, result.command);
        }
      }
    },
    [id, inputTracker, updateLastCommand]
  );

  // Says whether the terminal took the composer's text: the composer keeps a
  // refused draft where it was typed (#14945).
  const submitFromComposer = (
    text: string,
    imagePaths: readonly string[] | undefined,
    submissionToken?: string
  ) =>
    submitPaneComposerText(
      id,
      text,
      imagePaths,
      {
        canTakeInput: () => {
          const panel = usePanelStore.getState().panelsById[id];
          const pty = panel && isPtyPanel(panel) ? panel : undefined;
          return (
            !(isInputLockedOverride ?? pty?.isInputLocked === true) && pty?.isRestarting !== true
          );
        },
        onSending: () => withTerminalService((service) => service.notifyUserInput(id), id),
        onAccepted: () => {
          reportCanopySent(id);
          handleInput(buildTerminalSendPayload(text).trackerData);
          useHeldComposerSendStore.getState().clearDropped(id);
        },
        hold: paneComposerHold(id),
      },
      submissionToken
    );

  useEffect(() => {
    const handleFindInPanel = () => {
      // A held pane has no terminal to search (#12434), and its query would
      // land in whichever search bar the document happens to hold.
      if (!isFocused || isHeldPane || !canPanelTakeFind(containerRef.current)) return;
      // Remembered only on the way in, so a second Cmd+F from the search
      // field doesn't make the field the place to return to.
      if (!isSearchOpen || searchReturnRef.current?.paneId !== id) {
        searchReturnRef.current = { paneId: id, surface: paneSurfaceHoldingFocus(id) };
      }
      setIsSearchOpen(true);
      requestAnimationFrame(() => {
        // A modal that opened within the frame keeps the keys.
        if (canPanelTakeFind(containerRef.current)) focusPaneSearchInput(containerRef.current);
      });
    };

    window.addEventListener("daintree:find-in-panel", handleFindInPanel);
    return () => window.removeEventListener("daintree:find-in-panel", handleFindInPanel);
  }, [id, isFocused, isHeldPane, isSearchOpen]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // The Scratchpad is its own editor: its copy, Enter and Space are the
    // user's, never the terminal's.
    if (e.target instanceof Element && isScratchpadElement(e.target, id)) return;

    // Handle Cmd+C to copy xterm selection regardless of which child has focus.
    // This is needed because agent terminals focus the hybrid input bar, so
    // xterm's built-in copy handler never receives the copy event. Text the
    // user selected in a field or the composer copies itself instead.
    if (e.metaKey && e.key === "c" && !targetOwnsCopy(e.target)) {
      const managed = peekTerminalService()?.get(id) ?? null;
      if (managed?.terminal.hasSelection()) {
        e.preventDefault();
        void navigator.clipboard.writeText(managed.terminal.getSelection());
        return;
      }
    }

    const target = e.target as HTMLElement;

    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") {
      return;
    }

    if (target.tagName === "BUTTON" || target !== e.currentTarget) {
      return;
    }

    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setFocused(id);
    }
  };

  const getRefreshTierCallback = useCallback(() => {
    const terminal = getTerminal(id);
    return getTerminalRefreshTier(terminal, isFocused, {
      isFleetArmed: isArmed,
    });
  }, [getTerminal, id, isArmed, isFocused]);

  const handleClick = (e?: React.MouseEvent) => {
    // A click something inside already handled leaves the selection alone,
    // as ContentPanel does: a header chip opening its popover is one, and
    // selecting would send the keyboard home and close what it opened.
    if (e?.defaultPrevented) return;
    const target = e?.target as HTMLElement | null;
    const isBufferClick = !!target?.closest(".xterm");
    const managed = peekTerminalService()?.get(id) ?? null;
    if (isBufferClick && managed?.terminal.hasSelection()) {
      // Prevent ContentPanel from calling onFocus() which triggers parent
      // re-renders. Don't call setFocused() either — it triggers a
      // wake+restore cycle that calls terminal.reset(), clearing selection.
      // Scoped to buffer clicks: a click on pane chrome (e.g. the title)
      // must not be swallowed just because xterm has a leftover selection.
      e?.preventDefault();
      return;
    }

    // Chrome-level multi-select gestures only fire when the click
    // originates inside pane chrome (the title bar) AND not on an
    // interactive child of the chrome (overflow menu, close, restore,
    // title input, etc). Without the interactive guard, clicking the
    // overflow trigger of a pane while a fleet is armed would clear
    // the fleet before the menu opens. The passthrough whitelist lets
    // specific chrome elements (title span carries role="button" for
    // a11y) participate in fleet gestures without losing their a11y role.
    const isChromeClick = !!target?.closest("[data-pane-chrome]");
    const isPassthrough = !!target?.closest("[data-fleet-gesture-passthrough]");
    const isInteractiveChild =
      !isPassthrough &&
      !!target?.closest("button, input, textarea, select, a, [role='button'], [role='menuitem']");

    if (e && isChromeClick && !isInteractiveChild) {
      const terminal = getTerminal(id);
      const isEligible = !!(terminal && isFleetArmEligible(terminal));
      const armingStore = useFleetArmingStore.getState();
      const action = decideChromeAction(
        { shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey },
        {
          isEligible,
          isArmed: armingStore.armedIds.has(id),
          armedSize: armingStore.armedIds.size,
        }
      );

      if (action.type === "toggle") {
        // Empty fleet + shift/cmd-click on an unarmed pane: the focused
        // pane is the implicit "first member" so the user ends up with
        // a 2-pane fleet rather than a lonely toggled pane. Mirrors the
        // mental model of "I have one selected, now add another".
        if (armingStore.armedIds.size === 0 && !armingStore.armedIds.has(id)) {
          const focusedId = usePanelStore.getState().focusedId;
          if (focusedId && focusedId !== id) {
            const focusedTerminal = usePanelStore.getState().panelsById[focusedId];
            if (focusedTerminal && isFleetArmEligible(focusedTerminal)) {
              armingStore.armId(focusedId);
            }
          }
        }
        armingStore.toggleId(id);
        e.preventDefault();
        return;
      }
      if (action.type === "clear") {
        armingStore.clear();
        // fall through — setFocused below makes the clicked pane the
        // new exclusive selection.
      }
    }

    setFocused(id);
  };

  // Timestamp of the last pointermove over the xterm wrapper, used to tell a
  // physical click (preceded by movement) from an AT-synthesized routing event
  // (a bare pointerdown). Uses the event `timeStamp` clock for monotonicity.
  const lastXtermPointerMoveAtRef = useRef<number | null>(null);

  const handleXtermPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    lastXtermPointerMoveAtRef.current = e.timeStamp;
  };

  const handleXtermPointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;

    const target = e.target as HTMLElement | null;
    const xtermElement = target?.closest(".xterm");
    if (!xtermElement) return;

    // A bare pointerdown with no recent pointermove is likely screen reader
    // cursor routing (VoiceOver/NVDA), not a physical click. AT routing events
    // are indistinguishable from real clicks by their properties, so we infer
    // it from the absence of preceding movement.
    const isAtSynthesized = isLikelyAtSynthesizedPointer(
      lastXtermPointerMoveAtRef.current,
      e.timeStamp
    );

    const shouldSuppress = shouldSuppressUnfocusedClick({
      isFocused,
      isCursorPointer: xtermElement.classList.contains("xterm-cursor-pointer"),
      isShiftKey: e.shiftKey,
      isAltKey: e.altKey,
      isMac: isMac(),
    });

    if (!shouldSuppress) {
      // Pass-through cases — already-focused panes, link cells, the
      // force-selection click. Let the click reach xterm so selection, cursor
      // positioning, and mouse reporting work natively. The keyboard moving to
      // this pane's terminal stays this pane's business: the next pane anyone
      // arrives at still lands on home.
      return;
    }

    if (isAtSynthesized) {
      // Activate the pane but let the event reach xterm — preventDefault /
      // stopPropagation / setPointerCapture would swallow the routing event and
      // break cursor positioning for screen reader users.
      setFocused(id);
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    // Capture the pointer so follow-on pointermove/pointerup events route to
    // this wrapper instead of xterm's canvas. Without this, suppressing only
    // pointerdown still lets drag motion leak into PTY mouse-reporting modes
    // (DECSET 1002/1003) as escape sequences.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Element was detached (e.g. LRU view eviction). Safe to ignore.
    }

    // Activate the pane only. The `isFocused` effect below owns the handoff to
    // home via resolveTerminalPaneFocus; forcing xterm focus here would put the
    // keyboard on the terminal before the pane's own pass sees it, which then
    // keeps it there (#11465).
    setFocused(id);
  };

  // A file let go over the terminal lands where a click there would have put
  // the keyboard, in the grid and the dock alike: the pointerdown handler above
  // and the `isFocused` pass below, read the same way at the drop.
  const getDropClickTarget = (): TerminalFocusTarget =>
    getTerminalClickTarget({
      isFocused,
      home: selectHomeFocusTarget(useTerminalInputStore.getState()),
      hasHybridInputSurface: showHybridInputBar,
      isInputDisabled: isHybridInputDisabledForFocus,
      hybridInputEnabled,
      ...readXtermSelectionState(id),
      hybridInputOwnsDomFocus: paneSurfaceHoldingFocus(id) === "hybridInput",
    });

  const handleXtermPointerNoop = () => {};

  const handleRestart = () => {
    restartTerminal(id);
    inputTracker.reset();
  };

  const handleStartWithoutPluginTools = () => {
    void restartTerminal(id, { allowMissingPluginTools: true });
    inputTracker.reset();
  };

  const handleUpdateCwd = () => {
    setIsUpdateCwdOpen(true);
  };

  const handleTrash = () => {
    prepareUserClose([id])(() => trashPanel(id));
  };

  const handleDismissReconnectError = () => {
    clearReconnectError(id);
  };

  const handleDismissScrollbackRestoreError = () => {
    clearScrollbackRestoreError(id);
  };

  // No dismiss counterpart on purpose (#11776): the banner is the only sign
  // the pane is dead, so it clears when the rebuild actually succeeds, not
  // when the user waves it away. The busy state keeps the button spinning for
  // the rebuild's duration — it awaits a write drain, an addon load, an open
  // and a scrollback replay, well past the Doherty threshold.
  //
  // Stored as the id being rebuilt rather than a bare boolean: this component
  // is reused across tab switches within a group, so a plain flag would let a
  // retry on one terminal disable the Retry button of whichever terminal the
  // pane shows next — and let the first terminal's late settlement clear the
  // second one's busy state.
  const [retryingAttachId, setRetryingAttachId] = useState<string | null>(null);
  const isRebuildingDisplay = retryingAttachId === id;
  const handleRetryAttach = useCallback(() => {
    setRetryingAttachId(id);
    const service = peekTerminalService();
    // No service means its load failed: loading it again is the retry, and
    // XtermAdapter attaches the moment it lands. A repeat failure leaves the
    // banner up.
    void (
      service
        ? service.recoverPoisonedTerminal(id, { manual: true })
        : loadTerminalService().then(
            () => undefined,
            () => undefined
          )
    ).finally(() => setRetryingAttachId((current) => (current === id ? null : current)));
  }, [id]);

  useEffect(() => {
    peekTerminalService()?.setFocused(id, isFocused);

    // Selection alone never pulls focus into a held pane — restore selects a
    // pane on boot, and a recovery surface grabbing the keyboard there is a
    // focus steal. Explicit navigation goes through the handler below.
    if (!isFocused || isHeldPane) return;

    // A click into the Scratchpad of an unfocused pane selects the pane; the
    // caret it just placed must stay where it is (#12835).
    if (isScratchpadElement(document.activeElement, id)) return;

    // Read selection and focus ownership synchronously, before any handoff.
    // Deciding up front (rather than inside the deferred RAF) also keeps focus
    // from briefly landing on the ContentPanel container, which made screen
    // readers announce the container instead of the input bar. A surface a
    // caller asked for (a drop, type-anywhere) outranks home; a keyboard the
    // user already put on one of this pane's surfaces stays there. Home is
    // read rather than subscribed to: changing the setting isn't an arrival.
    const action = resolveTerminalPaneFocus({
      requested: requestedPaneSurface(id),
      home: selectHomeFocusTarget(useTerminalInputStore.getState()),
      hasHybridInputSurface: showHybridInputBar,
      isInputDisabled: isHybridInputDisabledForFocus,
      hybridInputEnabled,
      ...readXtermSelectionState(id),
      hybridInputOwnsDomFocus: paneSurfaceHoldingFocus(id) === "hybridInput",
      keepOwnedSurface: true,
    });

    if (action === "preserve") return;

    // A hybrid input still loading its lazy chunk takes the keyboard when it
    // mounts, unless something has moved it since (#10541).
    holdPaneFocus(id, action);
    // A press or a newer request before the frame supersedes this handoff.
    const epoch = captureFocusEpoch();

    if (action === "hybridInput") {
      // A RAF defers the handoff until the pane has painted.
      const rafId = requestAnimationFrame(() => {
        if (!isFocusEpochCurrent(epoch)) return;
        // A click into the notes can land between scheduling and this frame.
        if (isScratchpadElement(document.activeElement, id)) return;
        inputBarRef.current?.focusWithCursorAtEnd();
      });
      return () => {
        cancelAnimationFrame(rafId);
        inputBarRef.current?.cancelPendingFocus();
      };
    }

    const rafId = requestAnimationFrame(() => {
      if (!isFocusEpochCurrent(epoch)) return;
      if (isScratchpadElement(document.activeElement, id)) return;
      peekTerminalService()?.focus(id);
    });
    return () => cancelAnimationFrame(rafId);
  }, [
    id,
    isFocused,
    isHeldPane,
    showHybridInputBar,
    hybridInputEnabled,
    isHybridInputDisabledForFocus,
  ]);

  useEffect(() => {
    // The registry is how callers arrive at a pane they didn't just select: a
    // tab switch inside a focused tab group, `panel.focus`, Enter from the grid,
    // a dock pane revealed late. Each lands on home. A caller that names a
    // surface, or a request still current for this pane, gets that one
    // instead; a held pane has only its recovery controls.
    return registerPanelFocusHandler(id, (surface) => {
      // Dictation asks for the composer by name and nothing else. A recovery
      // control or the terminal isn't one: Enter after dictating would press the
      // control or reach the agent's prompt. The ask stays current, so the
      // composer takes it once it can; any other way in still falls back as
      // before (#14770).
      const forDictation = surface === "hybridInput" && requestedForDictation(id);
      if (isHeldPane) {
        if (forDictation) return false;
        const gate = recoveryGateRef.current;
        if (!gate) return false;
        (gate.querySelector<HTMLElement>("button:not([disabled])") ?? gate).focus();
        return gate.contains(document.activeElement);
      }
      const action = resolveTerminalPaneFocus({
        requested: surface ?? requestedPaneSurface(id),
        home: selectHomeFocusTarget(useTerminalInputStore.getState()),
        hasHybridInputSurface: showHybridInputBar,
        isInputDisabled: isHybridInputDisabledForFocus,
        hybridInputEnabled,
        ...readXtermSelectionState(id),
      });
      // An xterm that already owns the keyboard while holding a selection is a
      // completed handoff — the pane has focus, just not on the input bar.
      if (action === "preserve") return true;
      // A requested hybrid input resolves to the terminal only when the bar
      // can't take the keyboard now.
      if (forDictation && action === "xterm") return false;
      if (action === "hybridInput") {
        // The bar is rendered but its editor may still be lazy-loading. Decline
        // rather than falling through to xterm: the pane's own pass keeps a
        // keyboard it finds on the terminal, so a transient miss would leave
        // the user off the input bar.
        return inputBarRef.current?.focusWithCursorAtEnd() ?? false;
      }
      // Verify rather than predict. Neither map membership nor `isOpened` is
      // liveness — an instance is registered before its xterm opens, and the
      // flag stays true after a detach — so the only trustworthy signal is
      // whether focus actually landed inside this pane.
      peekTerminalService()?.focus(id);
      return containerRef.current?.contains(document.activeElement) ?? false;
    });
  }, [id, isHeldPane, showHybridInputBar, isHybridInputDisabledForFocus, hybridInputEnabled]);

  // Sync agent state to terminal service for scroll management
  useEffect(() => {
    peekTerminalService()?.setAgentState(id, agentState ?? "idle");
  }, [id, agentState]);

  // A blocked wait (`error`) gets an error banner.
  const waitingReason = usePanelStore((state) => {
    const panel = state.panelsById[id];
    return panel && isPtyPanel(panel) ? panel.waitingReason : undefined;
  });
  // Debounced the way the pane frame is, so the banner and the failed edge
  // arrive together and a momentary wait never flashes either.
  // A restart or an exit is the newer observation: the dead run's error wait
  // no longer describes the pane.
  const debouncedWait = useDockBlockedState(agentState);
  const isBlockedWait =
    debouncedWait === "waiting" && waitingReason === "error" && !isRestarting && !isExited;
  // Stopped on what Daintree read as a question or an approval: where Canopy's
  // reading would have told an ask from a finished turn, so its offer lives here.
  const askedOn =
    debouncedWait === "waiting" &&
    !isRestarting &&
    !isExited &&
    (waitingReason === "question" || waitingReason === "approval")
      ? waitingReason
      : null;
  const canopyOffer = useCanopyPaneOffer(id, askedOn !== null);
  const [blockedBannerDismissed, setBlockedBannerDismissed] = useState(false);
  const [relayDeployBannerDismissed, setRelayDeployBannerDismissed] = useState(false);
  const [relayUpdateBannerDismissed, setRelayUpdateBannerDismissed] = useState(false);
  const relayRemoval = useRelayRemoval(id, isDecisionsRemoveTerminalId(id));
  const relayRemovalCopy = relayRemoval ? describeRelayRemoval(relayRemoval) : null;
  // A dismissal holds until what the banner says changes.
  const [relayRemovalDismissed, setRelayRemovalDismissed] = useState<string | null>(null);

  // A tab group shows each of its tabs in this one pane, so what the user
  // opened or waved away here belongs to the tab they did it on: the terminal
  // the pane moves to starts with none of it (#16878). Reset while rendering,
  // so no frame of the new tab ever shows the old tab's state.
  const [shownTerminalId, setShownTerminalId] = useState(id);
  if (shownTerminalId !== id) {
    setShownTerminalId(id);
    setDismissedRestartPrompt(false);
    setIsSearchOpen(false);
    setIsUpdateCwdOpen(false);
    setIsAutoRestarting(false);
    setBlockedBannerDismissed(false);
    setRelayDeployBannerDismissed(false);
    setRelayUpdateBannerDismissed(false);
    setRelayRemovalDismissed(null);
  }
  // Folding and unfolding swap the control the keyboard is on; hand focus to
  // its counterpart once the swap has painted, unless it already moved on.
  const keepBlockedNoticeFocus = (label: string) => {
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      containerRef.current
        ?.querySelector<HTMLElement>(`[data-pane-banners] [aria-label="${label}"]`)
        ?.focus();
    });
  };
  const blockedAgentName = effectiveAgentId
    ? (getAgentConfig(effectiveAgentId)?.name ?? effectiveAgentId)
    : "Agent";

  useEffect(() => {
    if (!isBlockedWait) setBlockedBannerDismissed(false);
  }, [isBlockedWait]);

  // The current worktree's changed-file count drives the zero-change pill.
  // We prefer the explicit `worktreeId` prop (matches
  // `worktree.id` in WorktreeCard) over `cwd` so a user-initiated `cd` away
  // from the worktree root doesn't break the lookup.
  const reviewWorktreeId = worktreeId ?? cwd;
  // Undefined when there is no git status on record (no worktree, or not yet
  // polled): an unread status must never pass for a clean one.
  const observedChangedFileCount = useWorktreeStore((s) =>
    reviewWorktreeId
      ? s.worktrees.get(reviewWorktreeId)?.worktreeChanges?.changedFileCount
      : undefined
  );
  const completedWithNoChanges = agentState === "completed" && observedChangedFileCount === 0;

  const isWorking = agentState === "working";
  const allowPing = !isMaximized;

  const agentHeaderActions = (() => {
    if (!effectiveAgentId) return undefined;
    const agentConfig = getAgentConfig(effectiveAgentId);
    const agentName = agentConfig?.name ?? effectiveAgentId;
    return (
      <DropdownMenuItem
        onSelect={() =>
          void actionService.dispatch(
            "app.settings.openTab",
            { tab: "agents", subtab: effectiveAgentId },
            { source: "user" }
          )
        }
      >
        <Plug className="w-3.5 h-3.5 mr-2" />
        {agentName} settings…
      </DropdownMenuItem>
    );
  })();

  const restartBannerVariant = getRestartBannerVariant({
    isExited,
    exitCode,
    dismissedRestartPrompt,
    restartError,
    isRestarting,
    isAutoRestarting,
    exitBehavior,
    reconnectError,
    spawnError,
    backendStatus,
    sessionLostOnRestore: sessionLostBanner.sessionLostOnRestore,
    agentResumeOffer,
  });
  // Backend-dependent banners (restart / spawn / reconnect) describe failures
  // whose only recovery path runs through the host, so they're hidden while
  // any global recovery cause is active. The parse-error category covers
  // scrollback-restore failures, which are independent of host connectivity
  // (terminal still works) and stay visible during a backend flap.
  const suppressBackendDependent = useShouldSuppressLocalError("backend-dependent");
  const suppressParseError = useShouldSuppressLocalError("parse-error");
  const showRestartError = !suppressBackendDependent && Boolean(restartError);
  const showSpawnError = !suppressBackendDependent && Boolean(spawnError) && !restartError;
  const showReconnectError =
    !suppressBackendDependent && Boolean(reconnectError) && !restartError && !spawnError;
  // Scrollback restore is independent of PTY launch state (spawn/reconnect),
  // so it can co-exist with those banners. Only restartError, which already
  // implies a destroyed-and-respawning PTY, suppresses it.
  const showScrollbackRestoreError =
    !suppressParseError && Boolean(scrollbackRestoreError) && !restartError;
  const showRestartStatus = restartBannerVariant.type !== "none";
  // A lost session or a resume offer is an advisory: it sits below the
  // notices that need acting on, where an exit error or a restart in flight
  // sits with the failures.
  const isResumeOfferBanner =
    restartBannerVariant.type === "agent-resume-offer" ||
    restartBannerVariant.type === "agent-resume-refused";
  const isAdvisoryRestartBanner =
    restartBannerVariant.type === "session-resume-unavailable" || isResumeOfferBanner;
  const attachedProcessRunning = isAttachedProcessRunning({
    spawnStatus,
    runtimeStatus: runtimeStopped ? "exited" : undefined,
    isExited,
    isRestarting,
    hasSpawnError: Boolean(spawnError),
    hasRestartError: Boolean(restartError),
    backendStatus,
  });
  const offeredSessionId =
    restartBannerVariant.type === "agent-resume-offer" ? restartBannerVariant.sessionId : undefined;

  // Submit-lane status (#11875). `slow` stays ambient in the header pill; only
  // the escalated states get a banner, and only when the backend is healthy
  // enough for the message to mean anything.
  const submitStatus = useTerminalSubmitStatus(id, { isRestarting, isExited });
  const showSubmitStatusBanner =
    !suppressBackendDependent &&
    (submitStatus === "stalled" || submitStatus === "failed") &&
    !restartError &&
    !spawnError;

  return (
    <ContentPanel
      ref={containerRef}
      id={id}
      title={title}
      kind={kind}
      agentId={agentId}
      detectedAgentId={detectedAgentId}
      runtimeIdentity={runtimeIdentity}
      chrome={chrome}
      everDetectedAgent={everDetectedAgent}
      presetColor={livePresetColor}
      isFocused={isFocused}
      isMaximized={isMaximized}
      location={location}
      isMultiPanelGrid={isMultiPanelGrid}
      onFocus={onFocus}
      onClose={onClose}
      onToggleMaximize={onToggleMaximize}
      onTitleChange={onTitleChange}
      onMinimize={onMinimize}
      onRestore={onRestore}
      showRestoreControl={showRestoreControl}
      headerActions={agentHeaderActions}
      onRestart={handleRestart}
      isExited={isExited}
      exitCode={exitCode}
      isWorking={isWorking}
      agentState={agentState}
      completedWithNoChanges={completedWithNoChanges}
      activity={activity}
      lastCommand={lastCommand}
      detectedProcessId={detectedProcessId}
      queueCount={queueCount}
      flowStatus={flowStatus}
      submitStatus={submitStatus ?? undefined}
      isPinged={isPinged}
      wasJustSelected={wasJustSelected}
      isSelected={isSelected}
      isFleetFollower={isFleetFollower}
      isVoiceArming={isVoiceArming}
      tabs={tabs}
      onTabClick={onTabClick}
      onTabClose={onTabClose}
      onTabRename={onTabRename}
      onAddTab={onAddTab}
      className={cn(
        "terminal-pane",
        isPinged &&
          allowPing &&
          (wasJustSelected ? "animate-terminal-ping-select" : "animate-terminal-ping")
      )}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      tabIndex={0}
      role="group"
      data-armed={isArmed || undefined}
      aria-label={(() => {
        const armedSuffix = isArmed ? " (armed)" : "";
        if (!effectiveAgentId) {
          return `Terminal: ${title}${armedSuffix}`;
        }
        const agentConfig = getAgentConfig(effectiveAgentId);
        if (agentConfig) {
          return `${agentConfig.name} agent: ${title}${armedSuffix}`;
        }
        return `${effectiveAgentId} session: ${title}${armedSuffix}`;
      })()}
    >
      {terminalErrors.length > 0 && (
        // Flush to the pane's edges like every other banner in this slot; each
        // row draws its own band and divider.
        <CompactErrorList
          variant="flush"
          className="shrink-0"
          errors={terminalErrors}
          maxInline={2}
          onDismiss={dismissError}
          onRetry={handleErrorRetry}
          onCancelRetry={handleCancelRetry}
        />
      )}

      {/* A PTY-backed plugin kind's "needs setup" strip, in flow above the
          terminal rather than over it. Nothing for a plain terminal. */}
      {/* The pane's notices, failures first, then what needs acting on, then
          advisories. The stack never takes more than a little under half the
          pane: past that it scrolls, so a pile of notices cannot squeeze the
          terminal they are about out of view. Keyed, so a tab switch swaps the
          notices outright rather than fading the last tab's out, live
          callbacks and all, over the next one. */}
      <div
        key={`${id}-banners`}
        data-pane-banners
        className="flex shrink-0 flex-col max-h-[45%] overflow-y-auto overscroll-contain"
      >
        <BannerSlot visible={isBlockedWait}>
          {blockedBannerDismissed ? (
            // Dismissed, the explanation folds to one line rather than leaving
            // the failed edge as the pane's only sign: the glyph and the words
            // stay until the agent moves on.
            <InlineStatusBanner
              severity="error"
              layout="inline"
              title={`${blockedAgentName} stopped on an error`}
              action={{
                id: "show-blocked-details",
                label: "Details",
                variant: "dismiss",
                ariaLabel: "Show what stopped the agent",
                onClick: () => {
                  setBlockedBannerDismissed(false);
                  keepBlockedNoticeFocus("Fold this notice to one line");
                },
              }}
            />
          ) : (
            <InlineStatusBanner
              severity="error"
              title={`${blockedAgentName} stopped on an error`}
              description="Its last output reads like a blocking error, such as a rate limit, an overload or a sign-in problem. It may not continue on its own."
              closeAriaLabel="Fold this notice to one line"
              onClose={() => {
                setBlockedBannerDismissed(true);
                keepBlockedNoticeFocus("Show what stopped the agent");
              }}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={showRestartError}>
          {restartError && (
            <TerminalErrorBanner
              terminalId={id}
              error={restartError}
              onUpdateCwd={handleUpdateCwd}
              onRetry={handleRestart}
              onTrash={handleTrash}
              isRestarting={isRestarting}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={showSpawnError}>
          {spawnError && (
            <SpawnErrorBanner
              terminalId={id}
              error={spawnError}
              cwd={cwd}
              onUpdateCwd={handleUpdateCwd}
              onRetry={handleRestart}
              onTrash={handleTrash}
              onStartWithoutPluginTools={handleStartWithoutPluginTools}
              isRestarting={isRestarting}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={Boolean(attachError)}>
          {attachError && (
            <TerminalAttachErrorBanner
              terminalId={id}
              error={attachError}
              processRunning={attachedProcessRunning}
              onRetry={handleRetryAttach}
              isRetrying={isRebuildingDisplay}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={!suppressBackendDependent && showForceResumeStall}>
          <InlineStatusBanner
            severity="error"
            title="Terminal output stalled"
            description="An automatic refresh didn't clear it. Retry redraws the terminal from its latest output."
            action={{
              id: "retry-stalled-output",
              label: "Retry",
              icon: RefreshCw,
              variant: "primary",
              onClick: retryForceResumeStall,
              title: "Redraw the terminal from its latest output",
              ariaLabel: "Retry stalled terminal output",
              loading: isRetryingForceResumeStall,
            }}
          />
        </BannerSlot>

        <BannerSlot visible={showReconnectError}>
          {reconnectError && (
            <ReconnectErrorBanner
              terminalId={id}
              error={reconnectError}
              onDismiss={handleDismissReconnectError}
              onRestart={handleRestart}
              isRestarting={isRestarting}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={showSubmitStatusBanner}>
          {(submitStatus === "stalled" || submitStatus === "failed") && (
            <TerminalSubmitStatusBanner
              terminalId={id}
              status={submitStatus}
              isRestarting={isRestarting}
            />
          )}
        </BannerSlot>

        {/* A choice the pane waits on (#16045): no agent runs until it's made. */}
        <BannerSlot visible={presetSwitchRefused && !isRestarting}>
          <PresetSwitchRefusedBanner panelId={id} />
        </BannerSlot>

        <BannerSlot visible={showRestartStatus && !isAdvisoryRestartBanner}>
          <TerminalRestartStatusBanner
            variant={restartBannerVariant}
            onRestart={handleRestart}
            onDismiss={() =>
              restartBannerVariant.type === "session-resume-unavailable"
                ? sessionLostBanner.dismiss()
                : isResumeOfferBanner
                  ? dismissAgentResumeOffer(id)
                  : setDismissedRestartPrompt(true)
            }
            onStartNew={() => void startNewAfterRefusedResume(id)}
            onResumeConversation={
              offeredSessionId
                ? () => void resumeFromAgentEndOffer(id, offeredSessionId)
                : undefined
            }
            onDismissAll={
              restartBannerVariant.type === "session-resume-unavailable"
                ? sessionLostBanner.dismissAll
                : undefined
            }
            findSessionSlot={
              restartBannerVariant.type === "session-resume-unavailable" &&
              effectiveAgentId === "codex" ? (
                <FindCodexSessionAction panelId={id} />
              ) : (restartBannerVariant.type === "agent-resume-offer" ||
                  restartBannerVariant.type === "agent-resume-refused") &&
                restartBannerVariant.agentId === "codex" ? (
                <FindCodexSessionAction
                  panelId={id}
                  onOpenSession={(sessionId) => resumeFromAgentEndOffer(id, sessionId)}
                />
              ) : undefined
            }
          />
        </BannerSlot>

        {storedKind !== undefined && <PluginKindSetupStrip kind={storedKind} />}

        <BannerSlot visible={showScrollbackRestoreError}>
          {scrollbackRestoreError && (
            <ScrollbackRestoreErrorBanner
              terminalId={id}
              error={scrollbackRestoreError}
              onDismiss={handleDismissScrollbackRestoreError}
              onRestart={handleRestart}
              isRestarting={isRestarting}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={showRestartStatus && isAdvisoryRestartBanner}>
          <TerminalRestartStatusBanner
            variant={restartBannerVariant}
            onRestart={handleRestart}
            onDismiss={() =>
              restartBannerVariant.type === "session-resume-unavailable"
                ? sessionLostBanner.dismiss()
                : isResumeOfferBanner
                  ? dismissAgentResumeOffer(id)
                  : setDismissedRestartPrompt(true)
            }
            onStartNew={() => void startNewAfterRefusedResume(id)}
            onResumeConversation={
              offeredSessionId
                ? () => void resumeFromAgentEndOffer(id, offeredSessionId)
                : undefined
            }
            onDismissAll={
              restartBannerVariant.type === "session-resume-unavailable"
                ? sessionLostBanner.dismissAll
                : undefined
            }
            findSessionSlot={
              restartBannerVariant.type === "session-resume-unavailable" &&
              effectiveAgentId === "codex" ? (
                <FindCodexSessionAction panelId={id} />
              ) : (restartBannerVariant.type === "agent-resume-offer" ||
                  restartBannerVariant.type === "agent-resume-refused") &&
                restartBannerVariant.agentId === "codex" ? (
                <FindCodexSessionAction
                  panelId={id}
                  onOpenSession={(sessionId) => resumeFromAgentEndOffer(id, sessionId)}
                />
              ) : undefined
            }
          />
        </BannerSlot>

        <BannerSlot visible={paneInputNotice !== null}>
          {paneInputNotice === "blocked" && paneInputBlock ? (
            <TerminalInputBlockBanner block={paneInputBlock} panelId={id} />
          ) : (
            paneInputNotice === "confirmed" && <ControlConfirmedBanner />
          )}
        </BannerSlot>

        <BannerSlot visible={worktreeMoveBanner.visible}>
          <WorktreeMoveBanner
            destinationPath={worktreeMoveBanner.destinationPath}
            carriesDraft={worktreeMoveBanner.carriesDraft}
            deliveryFailed={worktreeMoveBanner.deliveryFailed}
            onTell={worktreeMoveBanner.tell}
            onDismiss={worktreeMoveBanner.dismiss}
          />
        </BannerSlot>

        <BannerSlot visible={voiceMicNotice !== null}>
          {voiceMicNotice && <VoiceMicNoticeBanner notice={voiceMicNotice} />}
        </BannerSlot>

        <BannerSlot visible={showInjectionBanner}>
          <InlineStatusBanner
            icon={injectionStatus === "waiting" ? Hourglass : Folders}
            severity={injectionStatus === "waiting" ? "neutral" : "info"}
            title={injectionStatus === "waiting" ? "Waiting for agent" : "Injecting context"}
            description={
              injectionStatus === "waiting"
                ? "Context will inject when the agent is idle"
                : undefined
            }
            contextLine={injectionStatus === "injecting" ? injectionProgress?.message : undefined}
            role="status"
            ariaLive="polite"
            action={{
              id: "cancel-context-injection",
              label: "Cancel",
              onClick: cancelInjection,
            }}
            descriptionExtras={
              injectionStatus === "injecting" ? (
                <ProgressBar
                  label="Context injection"
                  value={Math.round((injectionProgress?.progress ?? 0) * 100)}
                  size="thin"
                  className="mt-1.5"
                />
              ) : undefined
            }
          />
        </BannerSlot>

        <BannerSlot visible={canopyOffer !== null}>
          {canopyOffer && (
            <CanopyPaneOffer
              panelId={id}
              state={canopyOffer}
              agentName={blockedAgentName}
              reason={askedOn ?? "question"}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={agentAltScreenBanner.visible}>
          {altScreenAgentId && (
            <AgentAltScreenBanner
              agentId={altScreenAgentId}
              onDismiss={agentAltScreenBanner.dismiss}
            />
          )}
        </BannerSlot>

        <BannerSlot visible={isDecisionsDeployTerminalId(id) && !relayDeployBannerDismissed}>
          <RelayDeployBanner onDismiss={() => setRelayDeployBannerDismissed(true)} />
        </BannerSlot>

        <BannerSlot visible={isDecisionsUpdateTerminalId(id) && !relayUpdateBannerDismissed}>
          <RelayUpdateBanner onDismiss={() => setRelayUpdateBannerDismissed(true)} />
        </BannerSlot>

        <BannerSlot
          visible={relayRemovalCopy !== null && relayRemovalCopy.key !== relayRemovalDismissed}
        >
          {relayRemovalCopy && (
            <RelayRemovalBanner
              copy={relayRemovalCopy}
              onDismiss={() => setRelayRemovalDismissed(relayRemovalCopy.key)}
            />
          )}
        </BannerSlot>
      </div>

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 min-h-0 bg-surface-canvas flex flex-col">
          {isHeldForRecovery ? (
            <RestoreRecoveryGate
              key={id}
              panelId={id}
              isFocused={isFocused}
              containerRef={recoveryGateRef}
            />
          ) : spawnStatus === "missing-cli" && agentId ? (
            <MissingCliGate
              key={id}
              agentId={agentId}
              detail={getPanelCliDetail() ?? { state: "missing", resolvedPath: null, via: null }}
              onRunAnyway={runMissingCliAnyway}
              onAvailabilityReady={continueMissingCliLaunch}
              onOpenAgentSettings={() =>
                void actionService.dispatch(
                  "app.settings.openTab",
                  // A different program under the same command is fixed by choosing a copy.
                  getPanelCliDetail()?.incompatibleVersion !== undefined
                    ? { tab: "agents", subtab: agentId, sectionId: "agents-cli-copies" }
                    : { tab: "agents", subtab: agentId },
                  { source: "user" }
                )
              }
            />
          ) : isHeldForMemoryPressure ? (
            <MemoryPressureGate
              containerRef={recoveryGateRef}
              agentId={agentId}
              onLaunchAnyway={() => launchDespiteMemoryPressure(panelHoldKey(id))}
              onCancel={() => onClose()}
            />
          ) : isWaitingForControl ? (
            <DriveLeaseGate agentId={agentId} panelId={id} containerRef={recoveryGateRef} />
          ) : spawnStatus === "spawning" && !eagerAttach ? (
            <TerminalStartupPlaceholder agentId={agentId} onCancel={() => onClose()} />
          ) : spawnStatus === "failed" ? (
            showSpawnError || showRestartError ? (
              // The banner above already names the failure and its recovery; a
              // second error mark here only repeats it. The body keeps the
              // terminal's colour, so a failed pane reads as a dead terminal
              // rather than a hole in the grid.
              <div className="relative flex-1 min-h-0 bg-terminal-background" />
            ) : (
              <div className="relative flex-1 min-h-0">
                <PaneState
                  icon={<XCircle className="text-status-error" />}
                  title="Terminal failed to start"
                />
              </div>
            )
          ) : (
            <>
              <div className="flex-1 relative min-h-0">
                <div
                  className={cn(
                    "absolute inset-0",
                    (isBackendDisconnected || isBackendRecovering) &&
                      "pointer-events-none opacity-50"
                  )}
                  onPointerDownCapture={handleXtermPointerDownCapture}
                  onPointerMove={handleXtermPointerMove}
                  onPointerUp={handleXtermPointerNoop}
                >
                  <Suspense fallback={null}>
                    <XtermAdapter
                      key={`${id}-${restartKey}`}
                      terminalId={id}
                      launchAgentId={agentId}
                      detectedAgentId={detectedAgentId}
                      agentState={agentState}
                      isInputLocked={isInputLocked}
                      onReady={handleReady}
                      onExit={handleExit}
                      onInput={handleInput}
                      // Same selection path as a click on the pane, minus the
                      // event — which is exactly what leaves the shift/cmd fleet
                      // gestures behind, since those only fire for a real click
                      // that landed in pane chrome (#11809).
                      onDropSelect={handleClick}
                      dropClickTarget={getDropClickTarget}
                      onAttached={handleAttached}
                      className="absolute inset-0"
                      getRefreshTier={getRefreshTierCallback}
                      cwd={cwd}
                      hasBottomBar={showHybridInputBar}
                    />
                  </Suspense>
                  <ArtifactOverlayGate key={id} terminalId={id} worktreeId={worktreeId} cwd={cwd} />
                  {isSearchOpen && (
                    <LazyTerminalSearchBar
                      terminalId={id}
                      onClose={() => {
                        setIsSearchOpen(false);
                        // Restoring isn't arriving: the keyboard goes back to
                        // the surface that had it when search opened, home when
                        // neither did, resolved against what the pane can take
                        // by then. Asked now rather than a frame later, so it
                        // can't land after the user has moved to another pane;
                        // a hybrid input's own deferred grab is called off by
                        // this pane losing the selection.
                        const opened = searchReturnRef.current;
                        searchReturnRef.current = null;
                        const surface =
                          (opened?.paneId === id ? opened.surface : null) ??
                          selectHomeFocusTarget(useTerminalInputStore.getState());
                        requestPaneFocus(id, surface);
                      }}
                    />
                  )}
                </div>

                <TerminalChipRow
                  leading={isFleetPrimary ? <FleetDraftingPill /> : null}
                  trailing={<TerminalScrollIndicator terminalId={id} />}
                  notice={
                    // Keys typed here never reach agents armed on other hosts,
                    // so the pane they're typed into says so (#14957).
                    <FleetRawInputNotice
                      isArmed={isArmed}
                      isFocused={isFocused}
                      isInputLocked={isInputLocked}
                      hasComposer={showHybridInputBar}
                      isComposerDisabled={isHybridInputDisabled}
                    />
                  }
                />

                {(isBackendDisconnected || isBackendRecovering) && (
                  <TerminalBackendOverlay recovering={isBackendRecovering} />
                )}
              </div>

              {/* Outlives the composer: an agent that exited still says what became of the send. */}
              <HeldComposerSendRow
                key={id}
                terminalId={id}
                agentId={effectiveAgentId}
                canEdit={showHybridInputBar && !isHybridInputDisabled}
                inputBlocked={
                  isBackendDisconnected ||
                  isBackendRecovering ||
                  isInputLocked ||
                  isRestarting ||
                  inputBlock !== null
                }
              />
              {showHybridInputBar && (
                <Suspense fallback={null}>
                  <LazyHybridInputBar
                    ref={inputBarRef}
                    terminalId={id}
                    disabled={isHybridInputDisabled}
                    disabledPlaceholder={hybridInputDisabledPlaceholder}
                    followsDriver={followsDriver}
                    cwd={cwd}
                    agentId={effectiveAgentId}
                    agentHasLifecycleEvent={stateChangeTrigger !== undefined}
                    agentState={agentState}
                    restartKey={restartKey}
                    onActivate={handleClick}
                    onSend={({ text, imagePaths }) => void submitFromComposer(text, imagePaths)}
                    submitText={submitFromComposer}
                    onSendKey={(key) => {
                      if (!isInputLocked && !isRestarting) {
                        if (key === "escape") {
                          withTerminalService(
                            (service) => service.clearDirectingState(id, "escape-key"),
                            id
                          );
                        } else {
                          withTerminalService((service) => service.notifyUserInput(id), id);
                        }
                        if (key === "enter") reportCanopySent(id);
                        terminalClient.sendKey(id, key, PERSON_WRITER);
                      }
                    }}
                  />
                </Suspense>
              )}
            </>
          )}
        </div>
        <TerminalScratchpad key={id} terminalId={id} />
      </div>

      <UpdateCwdDialogGate
        key={id}
        isOpen={isUpdateCwdOpen}
        terminalId={id}
        currentCwd={cwd}
        onClose={() => setIsUpdateCwdOpen(false)}
      />
    </ContentPanel>
  );
}

export const TerminalPane = TerminalPaneComponent;
