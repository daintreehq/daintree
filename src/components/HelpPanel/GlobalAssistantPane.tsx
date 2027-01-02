import { lazy, Suspense, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeftRight,
  CircleHelp,
  CircleStop,
  Copy,
  Ellipsis,
  Eraser,
  Globe,
  History,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyTerminalId, terminalIdTail } from "@/lib/terminalIdCopy";
import { Callout } from "@/components/ui/Callout";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuMeta,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getAgentConfig } from "@/config/agents";
import { getViewHostId } from "@/hooks/useHostConnection";
import { isProjectViewCached, subscribeProjectViewLifecycle } from "@/lib/viewCacheState";
import { useCanopyStore } from "@/store/canopyStore";
import { stageGlobalAssistantResume } from "@/store/globalAssistantResumeConfirmStore";
import { useHelpPanelStore } from "@/store/helpPanelStore";
import { usePaletteStore } from "@/store/paletteStore";
import { useEscapeStack } from "@/hooks/useEscapeStack";
import { isBuiltInAgentId } from "@shared/config/agentIds";
import {
  GLOBAL_ASSISTANT_SESSION_LIMIT,
  GLOBAL_ASSISTANT_SLOT,
  GLOBAL_ASSISTANT_SLOTS,
  globalAssistantSessionNumber,
  type GlobalAssistantSlot,
} from "@shared/config/globalAssistantSessions";
import { isSameAssistantRun, type AgentDirectorySubject } from "@shared/types/agentDirectory";
import type {
  GlobalAssistantInputStamp,
  GlobalAssistantView,
  HelpPastSession,
} from "@shared/types/ipc/help";
import { useGlobalAssistant } from "./useGlobalAssistant";
import { useGlobalAssistantSessions } from "./useGlobalAssistantSessions";
import { GlobalSessionTabs, globalSessionPanelId, globalSessionTabId } from "./GlobalSessionTabs";
import {
  GLOBAL_CEILING_SENTENCE,
  NewSessionWithAgentLabel,
  SessionCeilingReason,
  announceSessionCeiling,
} from "./NewSessionWithAgentLabel";
import { useAssistantSendFailure } from "./useAssistantSendFailure";
import { GlobalAssistantTerminal } from "./GlobalAssistantTerminal";
import { HelpLaunchingState } from "./HelpLaunchingState";
import { refocusStartAfterCancel } from "./refocusStartAfterCancel";
import { HEADER_ACTION_CLASS } from "./HelpPanelHeader";
import { TabAgentMark } from "./HelpSessionTabs";
import { AssistantPluginMenuItems } from "@/components/Plugin/AssistantPluginMenuItems";
import { isListedAssistantAgent } from "./pastSessionsNote";

const LazyHelpPastSessionsPalette = lazy(() =>
  import("./HelpPastSessionsPalette").then((m) => ({ default: m.HelpPastSessionsPalette }))
);

function subscribeViewCache(onChange: () => void): () => void {
  return subscribeProjectViewLifecycle(() => onChange());
}

/** What stopping a session does, for its confirmation: a later session closes with it. */
function discardConsequence(
  slot: GlobalAssistantSlot,
  running: boolean,
  /** The session that takes over coordination when this one stops (#18143). */
  handsTo: GlobalAssistantSlot | null
): string {
  if (handsTo !== null) {
    const stops = running
      ? "Its agent stops in every window and the session closes with its conversation"
      : "The session closes in every window and its conversation is forgotten";
    return `${stops}. Session ${globalAssistantSessionNumber(handsTo)} takes over coordination and the workers this one launched`;
  }
  if (slot !== GLOBAL_ASSISTANT_SLOT) {
    return running
      ? "Its agent stops in every window and the session closes with its conversation"
      : "The session closes in every window and its conversation is forgotten";
  }
  return running
    ? "Its agent stops in every window and the next start opens a new conversation"
    : "Its kept conversation is forgotten and the next start opens a new one";
}

function runningSubject(view: GlobalAssistantView | null): AgentDirectorySubject | null {
  return view?.phase === "running" ? (view.subject ?? null) : null;
}

/** The run "Open in Assistant" chose is gone, whatever runs now. */
function chosenRunEnded(
  target: AgentDirectorySubject | null,
  view: GlobalAssistantView | null
): boolean {
  return target !== null && view !== null && !isSameAssistantRun(runningSubject(view), target);
}

/**
 * Whether the pane could type to the run `view` shows: not behind Canopy, and
 * showing the run "Open in Assistant" chose only once that run is seen running.
 */
function canTypeTo(
  canopyOpen: boolean,
  target: AgentDirectorySubject | null,
  view: GlobalAssistantView | null
): boolean {
  if (canopyOpen) return false;
  return target === null || isSameAssistantRun(runningSubject(view), target);
}

/**
 * The installation's one global Daintree Assistant, in the Assistant panel
 * (#14454). Main owns its run; this view attaches to read it while the pane is
 * on screen and lets go when it isn't, which never ends the run. Nothing here
 * starts a session except the person pressing Start.
 *
 * Every window shows the same terminal. One holds its input at a time: taken
 * from another window only by asking, and handed by main to a window that can
 * type when its holder goes. The pane types under the ownership it opened with,
 * so once input moves — even away and back — its stream is reopened and
 * anything still queued under the old ownership is refused by main. Each
 * window's composer keeps its own draft through all of that.
 *
 * A machine may run more sessions beside the first (#18142, #18322). The pane
 * shows the one this window picked, switches between them, starts a new one
 * on a chosen agent, and clears or stops only the one on screen.
 */
export function GlobalAssistantPane({
  isVisible,
  controlsHost,
  onOpenDocs,
  focusHandledThrough = -1,
  newSessionAgentIds = [],
}: {
  isVisible: boolean;
  /**
   * A focus request already served elsewhere. Picking Global on the scope switch
   * leaves the keyboard on the switch, where arrow keys keep working; only a
   * request made after that (or before, from a command) brings it here.
   */
  focusHandledThrough?: number;
  /** The panel header's slot for this run's agent and menu; nothing is drawn there without one. */
  controlsHost: HTMLElement | null;
  onOpenDocs: () => void;
  /** The installed agents a new session can start on. */
  newSessionAgentIds?: readonly string[];
}) {
  const isOpen = useHelpPanelStore((s) => s.isOpen);
  const target = useHelpPanelStore((s) => s.globalTarget);
  const slot = useHelpPanelStore((s) => s.globalSlot);
  const focusRequest = useHelpPanelStore((s) => s.focusRequest);
  const passiveFocusHandledThrough = useHelpPanelStore((s) => s.globalFocusHandledThrough);
  const canopyOpen = useCanopyStore((s) => s.isOpen);
  const viewCached = useSyncExternalStore(subscribeViewCache, isProjectViewCached);
  // A window bound to another host reaches that host's assistants, not this one's.
  const boundElsewhere = getViewHostId() !== null;
  const active = isOpen && isVisible && !viewCached && !boundElsewhere;
  // Attached behind Canopy or an ended run, the pane can't type, so input
  // nobody holds passes it over.
  const {
    view,
    attachmentId,
    error,
    start,
    claimInput,
    restart,
    discard,
    cancelLaunch,
    startNew,
    handCoordination,
    setKeepRunning,
  } = useGlobalAssistant(active, (shown) => canTypeTo(canopyOpen, target, shown), false, slot);
  const sessions = useGlobalAssistantSessions(active);
  const occupiedCount = sessions?.filter((session) => session.occupied).length ?? 0;
  const atLimit = occupiedCount >= GLOBAL_ASSISTANT_SESSION_LIMIT;
  // Named by number once a later session exists, so every window agrees which is which.
  const several =
    slot !== GLOBAL_ASSISTANT_SLOT ||
    (sessions?.some((session) => session.slot !== GLOBAL_ASSISTANT_SLOT && session.occupied) ??
      false);
  const sessionNumber = globalAssistantSessionNumber(slot);
  // A window bound to another host can't start this machine's sessions.
  const offersNewSession = newSessionAgentIds.length > 0 && !boundElsewhere;
  // The strip, and the panel it names, once the listing has said what there is.
  const tabsShown = several && sessions !== null && !boundElsewhere;
  const tabsId = useId();
  const [pendingConfirm, setPendingConfirm] = useState<{
    kind: "restart" | "discard";
    slot: GlobalAssistantSlot;
    generation: number;
    running: boolean;
    /** The session a stop of the coordinator hands coordination to, as the person is told (#18143). */
    handsTo?: GlobalAssistantSlot | null;
  } | null>(null);
  // The session and generation a Start was pressed at. A Cancel moves the generation
  // on, so Start is offered again at once, before the stopped launch has wound down.
  const [startedAt, setStartedAt] = useState<{ slot: number; generation: number } | null>(null);
  const [newPending, setNewPending] = useState(false);
  // As the header's own menu: Escape closes the open menu, not the panel.
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  useEscapeStack(isMenuOpen, () => setIsMenuOpen(false));
  const handleMenuOpenChange = (open: boolean) => {
    setIsMenuOpen(open);
    if (open && atLimit && offersNewSession) {
      announceSessionCeiling(GLOBAL_CEILING_SENTENCE);
    }
  };

  // A question asked about one session is put down once another is shown, and
  // never comes back with it.
  useEffect(() => {
    setPendingConfirm((current) => (current !== null && current.slot !== slot ? null : current));
  }, [slot]);

  // A later session stopped (here or in another window) is gone: the pane
  // goes to the lowest-numbered session still open, else the first, rather
  // than offering to start one nobody chose (#18322). Read off this
  // attachment's own news, never a state cached from before it.
  const vacated =
    slot !== GLOBAL_ASSISTANT_SLOT && attachmentId !== null && view !== null && !view.occupied;
  const survivor =
    sessions?.find((session) => session.slot !== slot && session.occupied)?.slot ??
    GLOBAL_ASSISTANT_SLOT;
  useEffect(() => {
    if (vacated) useHelpPanelStore.getState().selectGlobal(null, survivor);
  }, [vacated, survivor]);
  const rootRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);

  const subject = runningSubject(view);
  // The run "Open in Assistant" chose, gone by now: said, and its successor
  // never put in its place.
  const targetEnded = chosenRunEnded(target, view);
  const shown = targetEnded ? null : subject;
  const holdsInput = attachmentId !== null && view?.inputOwner === attachmentId;
  const stamp: GlobalAssistantInputStamp | null =
    holdsInput && attachmentId !== null && view
      ? { attachmentId, inputEpoch: view.inputEpoch }
      : null;
  const paneKey = shown
    ? `${shown.terminalId}:${shown.incarnation}:${stamp ? stamp.inputEpoch : "read"}`
    : null;
  // Held here, not in the terminal: input moving remounts that.
  const runKey = shown ? `${shown.terminalId}:${shown.incarnation}` : null;
  const { failure: sendFailure, start: startSend } = useAssistantSendFailure(runKey);

  const agentId = view?.agentId ?? null;
  const agentName = agentId ? (getAgentConfig(agentId)?.name ?? agentId) : null;
  const composerAgentId = agentId && isBuiltInAgentId(agentId) ? agentId : undefined;

  // Shown or asked for focus, the keyboard comes here, as a lane's tab hands it
  // to its terminal: to the composer, else the terminal, else the pane's one
  // action. The request may predate this lazily loaded pane, so none counts as
  // handled before it has mounted. A project switch bringing Global back
  // serves the request it found, mounted or not: the switch placed the keyboard.
  const handledFocusRef = useRef(focusHandledThrough);
  useEffect(() => {
    if (!isVisible || !isOpen) return;
    if (focusRequest <= Math.max(handledFocusRef.current, passiveFocusHandledThrough)) return;
    let frame = 0;
    const attempt = (tries: number) => {
      const root = rootRef.current;
      if (!root) return;
      if (root.contains(document.activeElement)) {
        handledFocusRef.current = focusRequest;
        return;
      }
      const editor = root.querySelector<HTMLElement>(".cm-content");
      if (editor) {
        editor.focus({ preventScroll: true });
        handledFocusRef.current = focusRequest;
        return;
      }
      const fallback =
        root.querySelector<HTMLElement>("[data-canopy-terminal] textarea") ??
        root.querySelector<HTMLElement>("[data-global-focus-target]");
      if (fallback && (tries > 30 || fallback.matches("[data-global-focus-target]"))) {
        fallback.focus({ preventScroll: true });
        handledFocusRef.current = focusRequest;
        return;
      }
      if (tries < 120) frame = requestAnimationFrame(() => attempt(tries + 1));
    };
    frame = requestAnimationFrame(() => attempt(0));
    return () => cancelAnimationFrame(frame);
  }, [isVisible, isOpen, focusRequest, paneKey, passiveFocusHandledThrough]);

  // Restart and stop act on the run this pane shows, never on a successor it
  // is hiding behind "ended".
  const controllable = view?.phase === "running" && !targetEnded;
  // A session with nothing running that still counts toward the limit can be
  // stopped too, so the limit is never a dead end.
  const stoppable = controllable || (view?.phase === "absent" && view.occupied && !targetEnded);
  const generation = view?.generation ?? 0;
  const starting = startedAt?.slot === slot && startedAt.generation === generation;

  const handleStart = async () => {
    if (starting) return;
    const at = { slot, generation };
    setStartedAt(at);
    try {
      await start();
    } finally {
      setStartedAt((current) => (current === at ? null : current));
    }
  };

  const handleNewSession = async (agentId: string) => {
    if (newPending) return;
    setNewPending(true);
    try {
      // Shown only if the panel still shows what it did when New was pressed:
      // a person who moved on meanwhile stays where they went.
      const asked = useHelpPanelStore.getState();
      await startNew(agentId, (claimed) => {
        const panel = useHelpPanelStore.getState();
        if (
          panel.isOpen === asked.isOpen &&
          panel.globalSelected &&
          panel.globalSlot === asked.globalSlot &&
          panel.globalTarget === asked.globalTarget
        ) {
          panel.selectGlobal(null, claimed);
        }
      });
    } finally {
      setNewPending(false);
    }
  };

  // With more than one session open, coordination can go to any that hasn't it
  // (#18143, #18322): the coordinator's menu names every other open session,
  // and another session's menu offers it to that session itself.
  const otherOpen = sessions?.filter((session) => session.slot !== slot && session.occupied) ?? [];
  const coordinationTargets: GlobalAssistantSlot[] =
    view?.occupied && otherOpen.length > 0 && !boundElsewhere && !targetEnded
      ? view.coordinating
        ? otherOpen.map((session) => session.slot)
        : otherOpen.some((session) => session.coordinating)
          ? [slot]
          : []
      : [];
  // A stop of the coordinator hands it to the lowest-numbered session left, as
  // main does. "None" is said only once every session is known: a listing that
  // failed leaves it unsaid, so main never refuses on what this view missed.
  const knowsEverySession = sessions?.length === GLOBAL_ASSISTANT_SLOTS.length;
  const stopHandsTo = view?.coordinating
    ? (otherOpen[0]?.slot ?? (knowsEverySession ? null : undefined))
    : null;
  const [handingOver, setHandingOver] = useState(false);
  const handleHandCoordination = async (to: GlobalAssistantSlot) => {
    if (handingOver) return;
    setHandingOver(true);
    try {
      await handCoordination(to);
    } finally {
      setHandingOver(false);
    }
  };

  // An earlier conversation of this session's can replace whatever it runs
  // (#18169): offered while nothing is starting, for an agent whose
  // transcripts can be listed. One whose agent isn't known yet asks main.
  const offersEarlier =
    view !== null &&
    !boundElsewhere &&
    !targetEnded &&
    (view.phase === "running"
      ? controllable
      : view.phase === "absent" && (slot === GLOBAL_ASSISTANT_SLOT || view.occupied)) &&
    (agentId === null || isListedAssistantAgent(agentId));
  const isEarlierOpen = usePaletteStore((s) => s.activePaletteId === "global-assistant-sessions");
  // Stays mounted once opened so the palette's exit animation can run.
  const [earlierMounted, setEarlierMounted] = useState(false);
  if (isEarlierOpen && !earlierMounted) setEarlierMounted(true);
  // The session as it was shown when the list was opened: a pick is asked
  // about against that, never against a successor the pane hasn't shown.
  const [earlierFor, setEarlierFor] = useState<{
    slot: GlobalAssistantSlot;
    generation: number;
    phase: GlobalAssistantView["phase"];
  } | null>(null);
  const earlierStale =
    earlierFor !== null &&
    (earlierFor.slot !== slot ||
      view?.generation !== earlierFor.generation ||
      view.phase !== earlierFor.phase ||
      targetEnded);
  // Put away once what it was opened for is gone, or the pane is.
  useEffect(() => {
    if (!active || earlierStale) {
      usePaletteStore.getState().closePalette("global-assistant-sessions");
    }
  }, [active, earlierStale]);
  useEffect(() => () => usePaletteStore.getState().closePalette("global-assistant-sessions"), []);
  const handleOpenEarlier = () => {
    if (view === null) return;
    setEarlierFor({ slot, generation: view.generation, phase: view.phase });
    usePaletteStore.getState().openPalette("global-assistant-sessions");
  };
  const handlePickEarlier = (session: HelpPastSession) => {
    if (earlierFor === null || earlierStale) return;
    stageGlobalAssistantResume({
      slot: earlierFor.slot,
      agentId: session.agentId,
      agentSessionId: session.sessionId,
      title: session.title,
      expected: { generation: earlierFor.generation, phase: earlierFor.phase },
      pluginName: null,
      namesSession: several,
    });
  };

  const confirmingHere = pendingConfirm !== null && pendingConfirm.slot === slot;
  const confirmName = several ? `global assistant session ${sessionNumber}` : "global assistant";
  const stopLabel = several ? `Stop session ${sessionNumber}` : "Stop global assistant";

  const handleCancelLaunch = () => {
    refocusStartAfterCancel(
      () => cancelLaunch(generation),
      () => startRef.current
    );
  };

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col"
      data-testid="help-global-assistant-pane"
    >
      {controlsHost &&
        createPortal(
          <>
            {/* The run's agent, set apart from the switch by its mark so it can't read
                as a third option. */}
            <span
              className="flex min-w-0 flex-1 items-center gap-1.5 pl-1 text-xs text-text-secondary"
              data-testid="help-global-agent"
            >
              {agentId && <TabAgentMark agentId={agentId} />}
              <span className="truncate">
                {[agentName, view?.presetName].filter(Boolean).join(" · ")}
              </span>
            </span>
            <DropdownMenu open={isMenuOpen} onOpenChange={handleMenuOpenChange}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className={HEADER_ACTION_CLASS}
                      aria-label="More actions"
                      aria-haspopup="menu"
                      data-testid="help-global-more"
                    >
                      <Ellipsis aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">More actions</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="min-w-[180px]">
                {controllable && (
                  <>
                    <DropdownMenuItem
                      destructive
                      focusHandoff
                      onSelect={() =>
                        setPendingConfirm({ kind: "restart", slot, generation, running: true })
                      }
                    >
                      <Eraser className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                      Clear conversation
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                {coordinationTargets.length > 0 && (
                  <>
                    {coordinationTargets.map((to) => (
                      <DropdownMenuItem
                        key={to}
                        disabled={handingOver}
                        onSelect={() => void handleHandCoordination(to)}
                        data-testid={`help-global-hand-coordination-${to}`}
                      >
                        <ArrowLeftRight className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                        {`Hand coordination to session ${globalAssistantSessionNumber(to)}`}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                  </>
                )}
                {offersNewSession && (
                  <>
                    {newSessionAgentIds.map((agentId) => (
                      <DropdownMenuItem
                        key={agentId}
                        disabled={atLimit || newPending}
                        onSelect={() => void handleNewSession(agentId)}
                        className={atLimit ? "data-[disabled]:opacity-100" : undefined}
                        data-testid={`help-global-new-${agentId}`}
                      >
                        <NewSessionWithAgentLabel agentId={agentId} parked={atLimit} />
                        {atLimit && (
                          <SessionCeilingReason
                            open={occupiedCount}
                            meta={DropdownMenuMeta}
                            limit={GLOBAL_ASSISTANT_SESSION_LIMIT}
                            sentence={GLOBAL_CEILING_SENTENCE}
                          />
                        )}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                  </>
                )}
                {offersEarlier && (
                  <DropdownMenuItem
                    focusHandoff
                    onSelect={handleOpenEarlier}
                    data-testid="help-global-resume-earlier"
                  >
                    <History className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                    Resume an earlier conversation…
                  </DropdownMenuItem>
                )}
                {/* The run on screen, as its tab's own menu offers it (#18308). */}
                {active && shown && (
                  <DropdownMenuItem
                    onSelect={() => copyTerminalId(shown.terminalId)}
                    data-testid="help-global-copy-id"
                  >
                    <Copy className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                    Copy terminal ID
                    <DropdownMenuMeta className="font-mono">
                      …{terminalIdTail(shown.terminalId)}
                    </DropdownMenuMeta>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={onOpenDocs}>
                  <CircleHelp className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                  Open docs
                </DropdownMenuItem>
                {/* Only for the run on screen: never one this pane isn't attached
                    to, or the successor behind an ended run. Always mounted, so it
                    holds the run the menu opened on through a restart's gap. */}
                <AssistantPluginMenuItems
                  subject={
                    active && shown
                      ? {
                          assistantScope: "global",
                          terminalId: shown.terminalId,
                          incarnation: shown.incarnation,
                          agentId: agentId ?? undefined,
                        }
                      : null
                  }
                />
                {/* The session's own, so only one this window can see is in use;
                    a Stop turns it off with the conversation (#18177). */}
                {view?.occupied && !boundElsewhere && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuCheckboxItem
                      checked={view.keepRunning}
                      onCheckedChange={(checked) => void setKeepRunning(checked === true)}
                      data-testid="help-global-keep-running"
                    >
                      Keep running across restarts
                    </DropdownMenuCheckboxItem>
                  </>
                )}
                {stoppable && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      destructive
                      focusHandoff
                      onSelect={() =>
                        setPendingConfirm({
                          kind: "discard",
                          slot,
                          generation,
                          running: controllable,
                          handsTo: stopHandsTo,
                        })
                      }
                      data-testid="help-global-stop"
                    >
                      <CircleStop className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                      {stopLabel}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>,
          controlsHost
        )}

      {earlierMounted && !boundElsewhere && (
        <Suspense fallback={null}>
          <LazyHelpPastSessionsPalette
            workspace={null}
            global={{ slot, onPick: handlePickEarlier }}
          />
        </Suspense>
      )}

      {tabsShown && (
        <GlobalSessionTabs
          idBase={tabsId}
          sessions={sessions}
          shownSlot={slot}
          onSelect={(next) => useHelpPanelStore.getState().selectGlobal(null, next)}
        />
      )}

      <div
        id={globalSessionPanelId(tabsId)}
        role={tabsShown ? "tabpanel" : undefined}
        aria-labelledby={tabsShown ? globalSessionTabId(tabsId, slot) : undefined}
        className="flex min-h-0 flex-1 flex-col"
      >
        {error !== null && (
          <div className="shrink-0 px-3 pb-2">
            <Callout severity="error" size="compact" title="Global assistant">
              {error}
            </Callout>
          </div>
        )}

        {boundElsewhere ? (
          <p className="px-6 py-8 text-center text-xs text-text-secondary">
            This window runs on another host. Open the global assistant from a window on this
            machine.
          </p>
        ) : targetEnded ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
            <p className="max-w-[30ch] text-sm text-text-secondary">
              The global assistant session you opened has ended
            </p>
            <Button
              variant="outline"
              onClick={() => useHelpPanelStore.getState().selectGlobal(null)}
              data-testid="help-global-show-current"
              data-global-focus-target=""
            >
              Show the global assistant
            </Button>
          </div>
        ) : view === null ? (
          <div className="flex-1" aria-busy="true" />
        ) : view.phase === "absent" ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-6 p-8 text-center">
            <p className="max-w-[32ch] text-sm text-text-secondary">
              One assistant for every project and window. It picks up its last conversation when
              there is one.
            </p>
            <Button
              ref={startRef}
              type="button"
              variant="contrast"
              onClick={() => void handleStart()}
              disabled={starting}
              data-testid="help-global-start"
              data-global-focus-target=""
            >
              <Globe aria-hidden="true" />
              Start global assistant
            </Button>
          </div>
        ) : view.phase === "launching" ? (
          // Keyed by the launch, so a new one counts its wait afresh.
          <HelpLaunchingState
            key={view.generation}
            phase="launching"
            isLoading
            onCancel={handleCancelLaunch}
          />
        ) : !shown || paneKey === null ? (
          // Running with no terminal to watch: its PTY is being brought back, or
          // couldn't be. Clear conversation stays in the menu above either way.
          <p role="status" className="px-6 py-8 text-center text-xs text-text-secondary">
            The global assistant's terminal isn't available. Clear the conversation from the menu if
            it doesn't come back.
          </p>
        ) : canopyOpen ? (
          <p className="px-6 py-8 text-center text-xs text-text-secondary">
            Canopy is open in this window. Close it to see the global assistant here.
          </p>
        ) : !active ? (
          // Hidden or cached, nothing streams: the draft is in the composer's store.
          <div className="flex-1" />
        ) : (
          <GlobalAssistantTerminal
            key={paneKey}
            subject={shown}
            stamp={stamp}
            agentId={composerAgentId}
            inputOwner={view.inputOwner}
            sendFailure={sendFailure}
            startSend={startSend}
            canClaimInput={controllable && attachmentId !== null}
            onClearConversation={
              controllable
                ? () => setPendingConfirm({ kind: "restart", slot, generation, running: true })
                : undefined
            }
            onClaimInput={() => {
              // Taking input remounts the terminal under the new ownership, which
              // drops the focused button; the keyboard follows to the composer.
              void claimInput().then((claimed) => {
                if (claimed) useHelpPanelStore.getState().requestFocus();
              });
            }}
          />
        )}
      </div>

      {/* Asked about the session on screen: switching away puts the question down. */}
      <ConfirmDialog
        isOpen={confirmingHere}
        title={
          pendingConfirm?.kind === "discard"
            ? several
              ? `Stop ${confirmName}?`
              : "Stop the global assistant?"
            : several
              ? `Clear ${confirmName}'s conversation?`
              : "Clear the global assistant's conversation?"
        }
        description={
          pendingConfirm?.kind === "discard"
            ? discardConsequence(
                pendingConfirm.slot,
                pendingConfirm.running,
                pendingConfirm.handsTo ?? null
              )
            : "Its agent stops in every window and a new conversation starts"
        }
        confirmLabel={pendingConfirm?.kind === "discard" ? stopLabel : "Clear conversation"}
        variant="destructive"
        onConfirm={() => {
          const pending = pendingConfirm;
          setPendingConfirm(null);
          if (!pending || pending.slot !== slot) return;
          // Acting on the run on screen: whatever replaces it is the one to follow.
          useHelpPanelStore.getState().selectGlobal(null, pending.slot);
          void (pending.kind === "discard"
            ? discard(pending.generation, pending.running, pending.handsTo)
            : restart(pending.generation));
        }}
        onClose={() => setPendingConfirm(null)}
      />
    </div>
  );
}
