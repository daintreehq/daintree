import React, {
  useCallback,
  useRef,
  forwardRef,
  useMemo,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { cn } from "@/lib/utils";
import { DURATION_300 } from "@/lib/animationUtils";
import { PanelHeader } from "./PanelHeader";
import { useIsDragging } from "@/components/DragDrop";
import { TitleEditingProvider, useTitleEditing } from "./TitleEditingContext";
import { TerminalHeaderContent } from "@/components/Terminal/TerminalHeaderContent";
import { TerminalStatusSlot } from "@/components/Terminal/TerminalStatusSlot";
import { TerminalAgentIndicator } from "@/components/Terminal/TerminalAgentIndicator";
import { TerminalContextMenu } from "@/components/Terminal/TerminalContextMenu";
import { PanelContextMenuTrigger } from "@/components/Terminal/PanelContextMenuTrigger";
import type { PanelKind, AgentState, PersistableFlowStatus } from "@/types";
import type { TerminalRuntimeIdentity } from "@shared/types/panel";
import type { ActivityState } from "@/components/Terminal/TerminalPane";
import type { TabInfo } from "./TabButton";
import { useDockBlockedState } from "@/components/Layout/useDockBlockedState";
import { usePreferencesStore, usePanelStore } from "@/store";
import { useFleetArmingStore } from "@/store/fleetArmingStore";
import { useMacroFocusStore } from "@/store/macroFocusStore";
import { useVoiceRecordingStore } from "@/store/voiceRecordingStore";
import { panelKindHasPty } from "@shared/config/panelKindRegistry";
import { usePanelRootFocus } from "./usePanelRootFocus";
import { useWorktreeColorMap } from "@/hooks/useWorktreeColorMap";
import { useWorktreeStore } from "@/hooks/useWorktreeStore";
import { deriveTerminalChrome, type TerminalChromeDescriptor } from "@/utils/terminalChrome";
import { getTerminalAgentDisplayState } from "@/utils/terminalAgentDisplayState";
import { getTerminalDisplayTitle } from "@/utils/terminalTitleDisplay";
import { tabDomId } from "./TabButton";
import { usePluginPanelActivity } from "./PluginPanelActivity";
import { isBuiltInPanelKind, isPtyPanel } from "@shared/types/panel";
import { useRunUnseenAsk } from "@/hooks/useRunFleetBand";
import { isUnseenAskPane } from "@/lib/paneSessionPresentation";
import { isFailedExitCode } from "@/store/panelFailureStore";
import { usePanelFailureEdge } from "./usePanelFailureEdge";
import { useGridGroupAttention } from "./gridGroupAttention";
import { useGridGroupTabReorder } from "./gridGroupTabReorder";
import {
  TERMINAL_REDRAW_FLASH_EVENT,
  type TerminalRedrawFlashDetail,
} from "@/services/terminal/redrawFlash";

// The overlay's --duration-300 animation, and how long the static ring stays
// up under reduced motion.
const REDRAW_FLASH_MS = DURATION_300;

/**
 * Base props for all panel types.
 * Panels include terminals, agent terminals, browser panels, and extension-provided panels.
 */
export interface BasePanelProps {
  id: string;
  title: string;
  worktreeId?: string;
  isFocused: boolean;
  isMaximized?: boolean;
  /**
   * Which presentation is rendering this panel. `"dialog"` means it is hosted
   * inside a modal by `PanelDialogHost`, which supplies the surrounding chrome
   * and its own header — so this panel draws neither.
   */
  location?: "grid" | "dock" | "dialog";
  isMultiPanelGrid?: boolean;
  onFocus: () => void;
  onClose: (force?: boolean) => void;
  onToggleMaximize?: () => void;
  onTitleChange?: (newTitle: string) => void;
  onMinimize?: () => void;
  onRestore?: () => void;
  showRestoreControl?: boolean;
}

export interface ContentPanelProps extends BasePanelProps {
  kind: PanelKind;
  children: ReactNode;

  // Slots
  headerContent?: ReactNode;
  /** Rows appended to the header's overflow menu. */
  headerActions?: ReactNode;
  /** Buttons drawn in the header itself, ahead of the window controls. */
  headerToolbar?: ReactNode;
  toolbar?: ReactNode;

  // Container customization
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  tabIndex?: number;
  role?: string;
  "aria-label"?: string;
  "aria-selected"?: boolean;

  // Terminal-specific header props (optional, only used for terminal/agent panels)
  agentId?: string;
  /** Runtime-detected agent identity (cleared on agent exit). Drives panel chrome. */
  detectedAgentId?: string;
  /** Canonical live runtime identity for terminal chrome. */
  runtimeIdentity?: TerminalRuntimeIdentity;
  /** Single descriptor consumed by all terminal chrome renderers. */
  chrome?: TerminalChromeDescriptor;
  /** Sticky: has an agent ever been live-detected. Not used for chrome. */
  everDetectedAgent?: boolean;
  detectedProcessId?: string;
  presetColor?: string;
  isExited?: boolean;
  exitCode?: number | null;
  isWorking?: boolean;
  agentState?: AgentState;
  activity?: ActivityState | null;
  activityStatus?: "working" | "waiting" | "success" | "failure";
  lastCommand?: string;
  queueCount?: number;
  flowStatus?: PersistableFlowStatus;
  /** Submit-lane state, forwarded to the auto-constructed TerminalHeaderContent (#11875). */
  submitStatus?: "slow" | "stalled" | "failed";
  /**
   * True when the agent transitioned to `completed` and the worktree's
   * changed-file count is zero. Leads the "Nothing to commit" settled trace
   * in the auto-constructed TerminalHeaderContent.
   */
  completedWithNoChanges?: boolean;
  onRestart?: () => void;
  isPinged?: boolean;
  wasJustSelected?: boolean;

  // Multi-select indicator. When the pane is part of an armed set of 2+
  // terminals, the title bar lifts. The outer container border stays as-is —
  // no extra outline. Focus styling differentiates "the pane I'm typing in"
  // from the other selected panes.
  isSelected?: boolean;

  // Receiver indicator for live broadcast. True when this pane is armed,
  // not the focused pane, and the fleet has 2+ members — i.e. keystrokes
  // typed elsewhere will fan out here. Renders an amber left stripe on the
  // title bar so the user can verify "yes, this pane will mirror" without
  // looking up at the fleet ribbon.
  isFleetFollower?: boolean;

  // True when voice dictation is in its pre-audio arming window targeting
  // this pane. Drives the panel-state-arming border cue (single load-bearing
  // signal during the ~200ms before the mic opens and recording chrome takes
  // over). Outranks waiting/working because it is user-initiated
  // and time-bounded.
  isVoiceArming?: boolean;

  /**
   * The task-first composition of `title` for a header too narrow to show the
   * full one. Set by the outer wrapper from the same store read as `title`;
   * the accessible name and the rename prefill stay on the full title.
   */
  compactTitle?: string;

  // Tab support. Reordering comes from the grid tab group by context.
  tabs?: TabInfo[];
  onTabClick?: (tabId: string) => void;
  onTabClose?: (tabId: string) => void;
  onTabRename?: (tabId: string, newTitle: string) => void;
  onAddTab?: () => void;
}

interface GridChromeInputs {
  /** Multi-pane grid gate — every ambient state below needs a sibling to contrast against. */
  showGridAttention: boolean;
  showSelectedChrome: boolean;
  showGridAgentHighlights: boolean;
  isVoiceArming: boolean;
  isFailed: boolean;
  isAsking: boolean;
  isWorkingState: boolean;
  isExitedClean: boolean;
}

/**
 * Resolves the grid pane's container chrome, ordered highest-priority first.
 * Selection is not gated on `showGridAttention`: a lone pane still has to show
 * that it, and not the dock or the Assistant, holds the keystrokes after the
 * user clicks back into it.
 *
 * The two states that need the user — failed and asking — always draw, because
 * they are rare and they are the reason to look at the grid at all; failed
 * only until the user has had the pane in front of them. Working is
 * the common case, so its edge stays behind the highlights preference: six
 * busy agents must not paint six frames. Both keep their edge while focused,
 * over the selected fill: the focused pane is the one last typed into, and
 * the user may be looking anywhere when it stops to ask or fails.
 */
function resolveGridPanelChromeClass({
  showGridAttention,
  showSelectedChrome,
  showGridAgentHighlights,
  isVoiceArming,
  isFailed,
  isAsking,
  isWorkingState,
  isExitedClean,
}: GridChromeInputs): string {
  if (showGridAttention && isVoiceArming) return "panel-state-arming";
  if (showGridAttention && isFailed) {
    return showSelectedChrome ? "terminal-selected panel-state-failed" : "panel-state-failed";
  }
  if (showGridAttention && isAsking) {
    return showSelectedChrome ? "terminal-selected panel-state-waiting" : "panel-state-waiting";
  }
  if (showSelectedChrome) return "terminal-selected";
  if (showGridAttention && showGridAgentHighlights && isWorkingState) return "panel-state-working";
  if (showGridAttention && isExitedClean) return "panel-state-exited";
  return "border-overlay hover:border-tint/[0.08]";
}

const ContentPanelInner = forwardRef<HTMLDivElement, ContentPanelProps>(function ContentPanelInner(
  {
    id,
    title,
    kind,
    isFocused,
    isMaximized = false,
    location = "grid",
    isMultiPanelGrid = true,
    worktreeId,
    onFocus,
    onClose,
    onToggleMaximize,
    onTitleChange,
    onMinimize,
    onRestore,
    showRestoreControl,
    children,
    headerContent,
    headerActions,
    headerToolbar,
    toolbar,
    className,
    onClick,
    onKeyDown,
    tabIndex,
    role,
    "aria-label": ariaLabel,
    "aria-selected": ariaSelected,
    agentId,
    detectedAgentId,
    runtimeIdentity,
    chrome,
    everDetectedAgent,
    detectedProcessId,
    presetColor,
    isExited = false,
    exitCode = null,
    isWorking: _isWorking = false,
    agentState,
    activity,
    activityStatus,
    lastCommand,
    queueCount = 0,
    flowStatus,
    submitStatus,
    completedWithNoChanges = false,
    onRestart,
    isPinged,
    wasJustSelected,
    isSelected = false,
    isFleetFollower = false,
    compactTitle,
    isVoiceArming = false,
    tabs,
    onTabClick,
    onTabClose,
    onTabRename,
    onAddTab,
  },
  ref
) {
  const isDragging = useIsDragging();
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Compose, never replace: TerminalPane forwards its own ref here and observes
  // the same node for resize/visibility. A callback ref may return a React 19
  // cleanup, and React then skips the usual `null` call — so that cleanup has to
  // be propagated or the caller's teardown never runs.
  const externalRef: React.Ref<HTMLDivElement> = ref;
  const setRootRef = useCallback<React.RefCallback<HTMLDivElement>>(
    (node) => {
      rootRef.current = node;
      if (typeof externalRef === "function") {
        const cleanup = externalRef(node);
        if (typeof cleanup === "function") {
          return () => {
            rootRef.current = null;
            cleanup();
          };
        }
        return undefined;
      }
      if (externalRef) {
        externalRef.current = node;
      }
      return undefined;
    },
    [externalRef]
  );
  const getRootNode = useCallback(() => rootRef.current, []);
  const titleEditing = useTitleEditing();
  const editingStartedAt = titleEditing.editingStartedAt;

  // Hover/focus preview from the fleet selection menu — true when the user
  // is previewing a state-preset menu item that *would* arm this pane. The
  // pane's title bar lifts to a neutral surface tint (not accent) so the
  // preview is unmistakable but doesn't squat on the focus anchor color.
  const isFleetPreviewed = useFleetArmingStore((s) => s.previewArmedIds.has(id));

  // Inverse of isFleetPreviewed: when a preset hover is *active* and this
  // pane is NOT in the would-be-armed set, dim it so the matched panes
  // stand out without competing visual chrome on the rest of the grid.
  // Gated on PTY-backed kinds so browser, dev-preview, and other non-fleet
  // panels (which are never in previewArmedIds) stay at full opacity —
  // dimming them would imply they could have been armed.
  const isPtyKind = panelKindHasPty(kind);
  const isFleetDimmed = useFleetArmingStore(
    (s) => isPtyKind && s.previewArmedIds.size > 0 && !s.previewArmedIds.has(id)
  );

  // The panel root is the focus target for every non-PTY kind — it takes DOM
  // focus when the panel becomes focused, and yields to whatever child input
  // the panel owns (FilePane's search box, a plugin's fields). PTY kinds are
  // skipped: TerminalPane owns their registry entry and routes focus to xterm
  // or the hybrid input bar, and two owners would race for one panel id.
  usePanelRootFocus({ id, isFocused, getNode: getRootNode, enabled: !isPtyKind });

  // One-shot ring pulse when this pane becomes the new primary on fleet
  // exit. Listens for the CustomEvent dispatched from FleetArmingRibbon's
  // exitFleet — keeps the cosmetic event out of any persistent store.
  const [showExitPulse, setShowExitPulse] = useState(false);
  useEffect(() => {
    let pulseTimer: number | null = null;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ panelId?: string }>).detail;
      if (!detail || detail.panelId !== id) return;
      setShowExitPulse(true);
      if (pulseTimer !== null) window.clearTimeout(pulseTimer);
      pulseTimer = window.setTimeout(() => {
        setShowExitPulse(false);
        pulseTimer = null;
      }, 240);
    };
    window.addEventListener("daintree:fleet-exit-pulse", handler);
    return () => {
      window.removeEventListener("daintree:fleet-exit-pulse", handler);
      if (pulseTimer !== null) window.clearTimeout(pulseTimer);
    };
  }, [id]);

  // A person's Redraw flashes the pane every time it runs (#18452). Each flash
  // gets a key never used before, so a second Redraw restarts the cue instead
  // of riding out the first.
  const [redrawFlashKey, setRedrawFlashKey] = useState<number | null>(null);
  useEffect(() => {
    let flashTimer: number | null = null;
    let flashes = 0;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRedrawFlashDetail>).detail;
      if (!detail || detail.panelId !== id) return;
      flashes += 1;
      setRedrawFlashKey(flashes);
      if (flashTimer !== null) window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => {
        setRedrawFlashKey(null);
        flashTimer = null;
      }, REDRAW_FLASH_MS);
    };
    window.addEventListener(TERMINAL_REDRAW_FLASH_EVENT, handler);
    return () => {
      window.removeEventListener(TERMINAL_REDRAW_FLASH_EVENT, handler);
      if (flashTimer !== null) window.clearTimeout(flashTimer);
      setRedrawFlashKey(null);
    };
  }, [id]);

  // Focus and select input when editing starts (handles context menu rename).
  // The delay must outlast Radix's `onCloseAutoFocus` window — otherwise the
  // dropdown/context-menu's focus restoration steals focus from the input
  // immediately after we grab it, the input fires `onBlur`, and editing ends
  // before the user sees it. 200ms covers Tier 2-fast palette/menu exit.
  // Only until the user takes over: a key or a click in the field cancels it, or
  // a fast F2-then-type would have its first characters (or its caret move)
  // re-selected and eaten by the next keystroke.
  useEffect(() => {
    const input = titleInputRef.current;
    if (titleEditing.isEditingTitle && input) {
      const timer = setTimeout(() => titleInputRef.current?.select(), 200);
      const cancel = () => clearTimeout(timer);
      input.addEventListener("keydown", cancel);
      input.addEventListener("pointerdown", cancel);
      return () => {
        cancel();
        input.removeEventListener("keydown", cancel);
        input.removeEventListener("pointerdown", cancel);
      };
    }
    return undefined;
  }, [titleEditing.isEditingTitle]);

  const showGridAttention = location === "grid" && !isMaximized && isMultiPanelGrid;
  const tabPanelId = `panel-body-${id}`;
  const activeTab = tabs && tabs.length > 1 ? tabs.find((t) => t.isActive) : undefined;
  const showGridAgentHighlights = usePreferencesStore((s) => s.showGridAgentHighlights);
  // When the Daintree Assistant region owns focus, suppress the grid panel's
  // `terminal-selected` accent so the visual "active surface" follows where
  // keystrokes are actually going. `focusedId` stays pinned (incumbent guard
  // — see #6959 in panelStore.assistantFocusGuard.test.ts), so spatial
  // navigation and action-target resolution are unaffected; only the chrome
  // releases. Ambient agent-state borders (`panel-state-*`) still render.
  const isAssistantActive = useMacroFocusStore((s) => s.focusedRegion === "assistant");
  // The frame follows focus alone. An armed follower keeps the title-bar lift
  // and its stripe (PanelHeader), but not the focus frame — otherwise every
  // receiver in a fleet looks like the pane the keystrokes go to.
  const showSelectedChrome = isFocused && !isAssistantActive;
  // Voice-dictation lock indicator: persistent amber border on the pinned
  // target. Selector returns a boolean for stable equality across unrelated
  // store updates (transcript deltas, audio levels). Renders independently of
  // panel-state-* so a locked working/waiting panel shows both signals.
  const isVoiceDictationLocked = useVoiceRecordingStore((s) => s.lockedTarget?.panelId === id);

  // Per-worktree color identity
  const worktreeColorMap = useWorktreeColorMap();
  const worktreeAccentColor = worktreeId ? worktreeColorMap?.[worktreeId] : undefined;
  // A plugin's panel is about whatever the plugin says it is, not the branch
  // it happened to open in, so its header names no branch. The worktree colour
  // and the binding itself stay.
  const namesWorktreeBranch = isBuiltInPanelKind(kind);
  const worktreeBranch = useWorktreeStore(
    useCallback(
      (state) => {
        if (!worktreeId || !worktreeAccentColor || !namesWorktreeBranch) return undefined;
        return state.worktrees.get(worktreeId)?.branch;
      },
      [worktreeId, worktreeAccentColor, namesWorktreeBranch]
    )
  );

  const terminalChrome = useMemo(
    () =>
      chrome ??
      deriveTerminalChrome({
        kind,
        launchAgentId: agentId,
        runtimeIdentity,
        detectedAgentId,
        detectedProcessId,
        agentState,
        runtimeStatus: isExited ? "exited" : undefined,
        exitCode,
        presetColor,
      }),
    [
      chrome,
      kind,
      agentId,
      runtimeIdentity,
      detectedAgentId,
      detectedProcessId,
      agentState,
      isExited,
      exitCode,
      presetColor,
    ]
  );
  const ownAgentState = agentState;
  const headerAgentState = getTerminalAgentDisplayState(terminalChrome, ownAgentState);
  // A grid tab group's hidden tabs reach the edge of the tab it shows, whatever
  // that tab's kind, without changing its header chip.
  const groupAttention = useGridGroupAttention(id, location);
  const groupTabReorder = useGridGroupTabReorder(id, location);
  const ambientAgentState = groupAttention?.ambientAgentState;
  // Determine effective agent state for container border styling.
  // ambientAgentState takes priority so tab groups can surface highest-urgency
  // state from hidden live-agent tabs without affecting the active header chip.
  const effectiveAgentState = ambientAgentState ?? ownAgentState;
  const isWorkingState = effectiveAgentState === "working";
  // The owning plugin's own report takes the same borders under the same
  // setting, but only the border: it never becomes this panel's agent state,
  // which also drives the header chip and `data-agent-state` (#13820). An agent
  // Daintree observes in a PTY-backed plugin panel keeps the border, as it
  // keeps the dock chip's glyph.
  const reportedActivity = usePluginPanelActivity(id);
  const pluginActivity = headerAgentState || ambientAgentState ? null : reportedActivity;
  // What the pane observed that needs the user, read straight off its record:
  // why it is waiting, and whether a launch, restart or reconnect failed.
  const paneSignals = usePanelStore(
    useShallow((state) => {
      const panel = state.panelsById[id];
      const pty = panel && isPtyPanel(panel) ? panel : undefined;
      return {
        waitingReason: pty?.waitingReason,
        isRestarting: pty?.isRestarting === true,
        spawnFailed: pty?.spawnError !== undefined,
        restartFailed: pty?.restartError !== undefined,
        reconnectFailed: pty?.reconnectError !== undefined && pty.reconnectError.type !== "timeout",
      };
    })
  );
  const ownUnseenAsk = useRunUnseenAsk(id);
  const ownBlockedState = useDockBlockedState(ownAgentState);
  // A restart or an exit is newer than the error wait it ends. The raw state
  // must still be waiting too: an agent exit moves it on without clearing the
  // reason, while the debounced state still holds the wait for a commit.
  const isBlockedWait =
    ownAgentState === "waiting" &&
    ownBlockedState === "waiting" &&
    paneSignals.waitingReason === "error" &&
    !paneSignals.isRestarting &&
    !isExited;
  // The amber edge marks an outstanding ask. The agent's own needs-you report
  // holds it until the next prompt; Canopy's unread ask, or with neither an
  // observed approval or question wait, holds it until the user has had it in
  // front of them, when the look takes the edge away while the header glyph
  // keeps to the band. A prompt that asks nothing, a hand-back, and any pane
  // the fleet hasn't reported draw no amber.
  // Only a live pane can ask. An error wait is never asking: it is failed
  // while the run is alive and nothing once a restart or exit replaces it.
  const ownCanAsk = paneSignals.waitingReason !== "error" && !paneSignals.isRestarting && !isExited;
  const ownAsking =
    ownCanAsk &&
    headerAgentState === "waiting" &&
    isUnseenAskPane(ownUnseenAsk, {
      agentState: ownAgentState,
      waitingReason: paneSignals.waitingReason,
      isRestarting: paneSignals.isRestarting,
    });
  // The group only reports waiting for a hidden tab asking unseen.
  const hiddenTabAsking = ambientAgentState === "waiting";
  const isAskingWait = ownAsking || hiddenTabAsking || pluginActivity?.shown === "waiting";
  const exitedFailed = isExited === true && isFailedExitCode(exitCode);
  // The red edge is for a failure the user hasn't had in front of them yet; the
  // header glyph and the inline banners keep it for as long as it lasts.
  const ownFailed = usePanelFailureEdge(
    id,
    {
      wait: isBlockedWait,
      exit: exitedFailed,
      spawn: paneSignals.spawnFailed,
      restart: paneSignals.restartFailed,
      reconnect: paneSignals.reconnectFailed,
      submit: submitStatus === "failed",
    },
    isFocused,
    location
  );
  // A hidden tab's failure clears only by that tab's own look, once shown.
  const isFailed = ownFailed || groupAttention?.hiddenTabFailed === true;

  // Auto-construct the terminal header for PTY-backed terminals when no custom
  // headerContent is provided. One gate covers both the metadata and the status
  // box, so a custom header never inherits either.
  const isAutoTerminalHeader = headerContent === undefined && kind === "terminal";
  const resolvedHeaderContent = useMemo(() => {
    if (headerContent !== undefined) return headerContent;
    if (isAutoTerminalHeader) {
      return (
        <TerminalHeaderContent
          id={id}
          kind={kind}
          // The lifecycle state, not the glyph's display state: the display
          // state folds `completed` into `waiting` for the indicator, which
          // would keep the row's settled trace (cost, "Nothing to commit")
          // from ever rendering.
          agentState={agentState}
          activityStatus={activityStatus}
          lastCommand={lastCommand}
          isExited={isExited}
          exitCode={exitCode}
          queueCount={queueCount}
          completedWithNoChanges={completedWithNoChanges}
        />
      );
    }
    return null;
  }, [
    headerContent,
    isAutoTerminalHeader,
    kind,
    id,
    agentState,
    activityStatus,
    lastCommand,
    isExited,
    exitCode,
    queueCount,
    completedWithNoChanges,
  ]);

  // A mixed tab group keeps both trailing boxes (empty, `null`) while a
  // non-terminal tab is active, so switching tabs cannot move the controls.
  const reservesTerminalSlots =
    isAutoTerminalHeader || (tabs?.some((tab) => panelKindHasPty(tab.kind)) ?? false);

  // Transient status gets its own reserved box ahead of the window controls
  // rather than joining the metadata above (#12374).
  const resolvedHeaderStatus = useMemo(() => {
    if (isAutoTerminalHeader) {
      return <TerminalStatusSlot id={id} flowStatus={flowStatus} submitStatus={submitStatus} />;
    }
    return reservesTerminalSlots ? null : undefined;
  }, [isAutoTerminalHeader, reservesTerminalSlots, id, flowStatus, submitStatus]);

  // Only agent terminals get the glyph box. A launched agent keeps it after
  // exit so the controls don't shift; a plain shell gains it once an agent is
  // detected in it, or once agent state arrives ahead of identity (#6650).
  const isAgentTerminal =
    agentId != null || terminalChrome.isAgent || headerAgentState !== undefined;
  const reservesAgentSlot =
    (isAutoTerminalHeader && isAgentTerminal) ||
    (tabs?.some(
      (tab) =>
        panelKindHasPty(tab.kind) &&
        (tab.launchAgentId != null ||
          tab.chrome.isAgent ||
          getTerminalAgentDisplayState(tab.chrome, tab.agentState) !== undefined)
    ) ??
      false);

  // The glyph is an agent pane's permanent status, so its slot is never left
  // empty where the display state withholds one (#16138): an exit the pane has
  // seen draws exited, a restart idle, and anything else what the pane last
  // observed. For the glyph only — `headerAgentState`, `data-agent-state` and
  // the edges keep the observation.
  const indicatorAgentState: AgentState =
    headerAgentState ??
    (paneSignals.isRestarting
      ? "idle"
      : isExited === true || ownAgentState === "exited"
        ? "exited"
        : (ownAgentState ?? "idle"));

  // The agent state glyph goes to PanelHeader's far-right box, past the close
  // button, and is never folded into the metadata row.
  const resolvedAgentIndicator = useMemo(() => {
    if (isAutoTerminalHeader && isAgentTerminal) {
      return (
        <TerminalAgentIndicator
          id={id}
          agentState={indicatorAgentState}
          activity={activity}
          isExited={isExited}
          exitCode={exitCode}
        />
      );
    }
    return reservesAgentSlot ? null : undefined;
  }, [
    isAutoTerminalHeader,
    isAgentTerminal,
    reservesAgentSlot,
    id,
    indicatorAgentState,
    activity,
    isExited,
    exitCode,
  ]);

  const handleTitleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!onTitleChange) return;
      titleEditing.startEditing();
      requestAnimationFrame(() => titleInputRef.current?.select());
    },
    [onTitleChange, titleEditing]
  );

  const commitTitle = useCallback(
    (opts?: { allowReset?: boolean }) => {
      titleEditing.stopEditing();
      const trimmed = titleEditing.editingValue.trim();
      // Unchanged submit (incl. whitespace-only edits) is a no-op so an
      // accidental Enter can't lock a stale composed title.
      if (trimmed === title.trim()) return;
      // Empty commit is an explicit reset to the identity-derived default —
      // but only on Enter (allowReset); blur-empty cancels (ambiguous intent).
      if (!trimmed && !opts?.allowReset) return;
      onTitleChange?.(trimmed);
    },
    [titleEditing, title, onTitleChange]
  );

  const handleTitleSave = useCallback(() => {
    // Ignore spurious blurs that happen while overlay-restoration logic is
    // racing the input's mount. When the rename action starts editing from a
    // context menu, Radix's `onCloseAutoFocus` may steal focus from the input
    // moments after we focus it — this fires a stray blur. Re-anchor focus on
    // the input instead of saving with the unchanged value.
    //
    // Only the BLUR path needs this suppression — explicit Enter (handled
    // by handleTitleInputKeyDown) calls commitTitle directly so a fast
    // type-then-Enter flow still saves immediately.
    if (editingStartedAt && Date.now() - editingStartedAt < 300) {
      requestAnimationFrame(() => titleInputRef.current?.focus());
      return;
    }
    commitTitle();
  }, [editingStartedAt, commitTitle]);

  const handleTitleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!onTitleChange) return;
      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        titleEditing.startEditing();
        requestAnimationFrame(() => titleInputRef.current?.select());
      }
    },
    [onTitleChange, titleEditing]
  );

  const handleTitleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      // Enter and Escape unmount the field; hand focus back to the title so a
      // keyboard rename ends where it started rather than on the body.
      const returnFocus = () => requestAnimationFrame(() => titleRef.current?.focus());
      if (e.key === "Enter") {
        // Don't intercept Enter while an IME composition is being committed.
        if (e.nativeEvent.isComposing) return;
        e.preventDefault();
        commitTitle({ allowReset: true });
        returnFocus();
      } else if (e.key === "Escape") {
        // The press cancels the rename and nothing else, a dictation included.
        e.preventDefault();
        titleEditing.stopEditing();
        titleEditing.setEditingValue(title);
        returnFocus();
      }
    },
    [commitTitle, title, titleEditing]
  );

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      onClick?.(e);
      if (!e.defaultPrevented) {
        onFocus();
      }
    },
    [onFocus, onClick]
  );

  const panelSurface = (
    <div
      ref={setRootRef}
      data-panel-id={id}
      data-panel-location={location}
      data-detected-process-id={detectedProcessId || undefined}
      data-detected-agent-id={detectedAgentId || undefined}
      data-launch-agent-id={agentId || undefined}
      data-ever-detected-agent={everDetectedAgent ? "true" : undefined}
      data-chrome-agent-id={terminalChrome.agentId || undefined}
      data-agent-state={headerAgentState || undefined}
      data-ambient-agent-state={ambientAgentState || undefined}
      data-runtime-kind={terminalChrome.runtimeKind}
      data-runtime-icon-id={terminalChrome.iconId || undefined}
      data-selected={isSelected || undefined}
      data-fleet-dimmed={isFleetDimmed || undefined}
      style={{ contain: "content" }}
      className={cn(
        // Dual sizing contract, because the panel root is hosted under both
        // block-level and flex parents. `h-full` fills the block wrappers the
        // grid layouts use. `flex-1 min-h-0` covers the flex columns (dialog
        // body, dock slot, the registry's fade wrapper): there `h-full`
        // resolves against an indefinite parent and collapses to `auto`, so the
        // panel sizes to its content, the pane's own scroller never overflows,
        // and a long file just clips (#11254). Every wrapper between a host and
        // a pane root has to carry this same pair — see panels/registry.tsx.
        "flex flex-col h-full flex-1 min-h-0 overflow-hidden group/panel",
        location === "grid" && !isMaximized && "bg-surface",
        // Dialog joins the dock/maximized bucket: AppDialog already draws the
        // surface, border, radius, and shadow, so a second set here would
        // read as a panel nested inside a panel.
        (location === "dock" || location === "dialog" || isMaximized) && "bg-surface-canvas",
        location === "grid" &&
          !isMaximized &&
          "rounded-lg border shadow-[var(--theme-shadow-ambient)] transition-colors duration-150",
        location === "grid" &&
          !isMaximized &&
          resolveGridPanelChromeClass({
            showGridAttention,
            showSelectedChrome,
            showGridAgentHighlights,
            isVoiceArming,
            isFailed,
            isAsking: isAskingWait,
            isWorkingState: isWorkingState || pluginActivity?.shown === "working",
            // A clean exit recedes on the edge: its text keeps full contrast. A
            // failed exit takes failed above until it has been seen, then
            // recedes the same way.
            isExitedClean: isExited === true && !isFailed,
          }),
        location === "grid" && isMaximized && "border-0 rounded-none z-[var(--z-maximized)]",
        // Voice-dictation lock border overrides ambient state colours so the
        // pinned target stays unambiguously visible. Applied after the state
        // ternary so its border-color/box-shadow wins by source order.
        location === "grid" &&
          !isMaximized &&
          isVoiceDictationLocked &&
          "panel-voice-dictation-locked",
        isFleetDimmed && "fleet-pane-dimmed",
        className
      )}
      onClick={handleClick}
      onKeyDown={onKeyDown}
      // -1 keeps the root out of the Tab sequence while making it a valid
      // script-focus target; a plain div with no tabindex silently ignores
      // .focus(). TerminalPane passes 0 explicitly and keeps it.
      tabIndex={tabIndex ?? -1}
      role={role}
      aria-label={ariaLabel}
      aria-selected={ariaSelected}
    >
      {/* The dialog presentation draws its own AppDialog.Header with the
            title, close, and "Open as panel" controls. Rendering PanelHeader
            too would duplicate title/close and expose grid-only affordances
            (rename, move to dock, maximize, trash) that a modal can't honour. */}
      {location !== "dialog" && (
        <PanelContextMenuTrigger>
          <PanelHeader
            isDragging={isDragging}
            id={id}
            title={title}
            compactTitle={compactTitle}
            tabPanelId={tabPanelId}
            kind={kind}
            agentId={agentId}
            chrome={terminalChrome}
            presetColor={presetColor}
            worktreeAccentColor={worktreeAccentColor}
            worktreeBranch={worktreeBranch}
            // The header lifts with the frame, not with the store's focused id:
            // while the assistant holds the keyboard, the pane it will hand back
            // to keeps neither, so only one surface reads as where you are.
            isFocused={showSelectedChrome}
            isMaximized={isMaximized}
            location={location}
            isEditingTitle={titleEditing.isEditingTitle}
            editingValue={titleEditing.editingValue}
            titleInputRef={titleInputRef}
            titleRef={titleRef}
            onEditingValueChange={titleEditing.setEditingValue}
            onTitleDoubleClick={handleTitleDoubleClick}
            onTitleKeyDown={handleTitleKeyDown}
            onTitleInputKeyDown={handleTitleInputKeyDown}
            onTitleSave={handleTitleSave}
            onClose={onClose}
            onFocus={onFocus}
            onToggleMaximize={onToggleMaximize}
            onTitleChange={onTitleChange}
            onMinimize={onMinimize}
            onRestore={onRestore}
            showRestoreControl={showRestoreControl}
            onRestart={onRestart}
            isPinged={isPinged}
            wasJustSelected={wasJustSelected}
            isSelected={isSelected}
            isFleetFollower={isFleetFollower}
            isFleetPreviewed={isFleetPreviewed}
            headerContent={resolvedHeaderContent}
            headerStatus={resolvedHeaderStatus}
            agentIndicator={resolvedAgentIndicator}
            headerActions={headerActions}
            headerToolbar={headerToolbar}
            tabs={tabs}
            groupId={groupTabReorder?.groupId}
            onTabClick={onTabClick}
            onTabClose={onTabClose}
            onTabRename={onTabRename}
            onAddTab={onAddTab}
            onTabReorder={groupTabReorder?.onTabReorder}
          />
        </PanelContextMenuTrigger>
      )}

      {toolbar}

      {/* The tab strip's controlled region: every tab points here, and the
          region is named by whichever tab is active. */}
      <div
        id={tabPanelId}
        role={activeTab ? "tabpanel" : undefined}
        aria-labelledby={activeTab ? tabDomId(activeTab.id) : undefined}
        className="flex-1 min-h-0 relative flex flex-col"
        data-pane-body=""
      >
        {children}
      </div>

      {showExitPulse ? <span className="fleet-exit-pulse-overlay" aria-hidden="true" /> : null}
      {redrawFlashKey !== null ? (
        <span
          key={redrawFlashKey}
          className="terminal-redraw-flash-overlay"
          data-testid="terminal-redraw-flash"
          aria-hidden="true"
        />
      ) : null}
    </div>
  );

  // A dialog-presented panel gets no context menu: every command it offers is
  // grid/dock-scoped (move to grid, rename, background, trash, remove) and
  // would act on a panel the user can only see inside a modal.
  if (location === "dialog") return panelSurface;

  // A terminal's content has no menu of its own, so the whole pane opens the
  // panel menu. Every other kind's body does — a file's text, a tree row, a
  // page — so there the menu belongs to the title bar alone (#13422).
  return (
    <TerminalContextMenu
      terminalId={id}
      forceLocation={location}
      triggerScope={isPtyKind ? "surface" : "header"}
    >
      {panelSurface}
    </TerminalContextMenu>
  );
});

/**
 * Universal content panel component.
 * Base container for all panel types: terminals, agents, browsers, and extensions.
 */
export const ContentPanel = forwardRef<HTMLDivElement, ContentPanelProps>(
  function ContentPanel(props, ref) {
    // Resolve the display title once for both the header and the rename
    // editor (WYSIWYG prefill): task-composed in the grid and in a dock
    // preview alike, so a preview names the session its chip names. Non-pty panels keep the caller-provided title untouched, and
    // a parent-supplied override (props.title differing from the stored panel
    // title, e.g. the fleet scope's worktree prefix) always wins.
    const showAgentTaskTitles = usePreferencesStore((s) => s.showAgentTaskTitles);
    const propsTitle = props.title;
    const composedTitle = usePanelStore((s) => {
      const panel = s.panelsById[props.id];
      if (!panel || !isPtyPanel(panel) || panel.title !== propsTitle) return undefined;
      return getTerminalDisplayTitle(panel, "full", { showTask: showAgentTaskTitles });
    });
    // The task alone, which is what the header paints: the brand mark beside it
    // already names the agent. Only when the compact form actually differs.
    const compactTitle = usePanelStore((s) => {
      const panel = s.panelsById[props.id];
      if (!panel || !isPtyPanel(panel) || panel.title !== propsTitle) return undefined;
      const compact = getTerminalDisplayTitle(panel, "compact", { showTask: showAgentTaskTitles });
      return compact && compact !== composedTitle ? compact : undefined;
    });
    const effectiveTitle = composedTitle ?? props.title;
    return (
      <TitleEditingProvider
        id={props.id}
        title={effectiveTitle}
        onTitleChange={props.onTitleChange}
      >
        <ContentPanelInner
          {...props}
          title={effectiveTitle}
          compactTitle={compactTitle}
          ref={ref}
        />
      </TitleEditingProvider>
    );
  }
);
