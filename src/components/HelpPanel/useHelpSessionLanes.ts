import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import { logWarn } from "@/utils/logger";
import { getTerminalTaskTitle } from "@/utils/terminalTitleDisplay";
import {
  acquireHelpSessionController,
  releaseHelpSessionController,
} from "@/controllers/helpSessionControllerRegistry";
import {
  useHelpPanelStore,
  selectSlot,
  selectOpenSlots,
  selectHasRoomForSession,
} from "@/store/helpPanelStore";
import { usePanelStore } from "@/store";
import { usePreferencesStore } from "@/store/preferencesStore";
import { actionService } from "@/services/ActionService";
import { schedulesClient } from "@/clients/schedulesClient";
import { notify } from "@/lib/notify";
import { UNDO_TOAST_DURATION_MS } from "@/lib/undoToast";
import { MAX_ASSISTANT_SLOTS, assistantSlotKey } from "@shared/config/assistantSlots";
import { CLOSE_CONFIRM_AGENT_STATES } from "@shared/types/agent";
import { isPtyPanel } from "@shared/types/panel";
import type { HelpPastSession } from "@shared/types/ipc/help";
import type { HelpPastSessionPickOutcome } from "@/services/actions/definitions/helpActions";
import type { HelpSessionTab } from "./HelpSessionTabs";
import { sessionSlotLabel, trimSessionTabTitle } from "./sessionTabTitle";
import { claimedHelpLaneKeys } from "@/lib/helpLaneClaims";
import {
  isListedAssistantAgent,
  lookUpPastSession,
  type PendingCloseCost,
} from "./pastSessionsNote";
import { freshSessionLaunch, readKeptLanes } from "./keptLanes";
import { useFocusStore } from "@/store/focusStore";
import { isHelpControlHeld, quietDrivenElsewhere } from "@/controllers/helpDriveLease";

/** How a closed lane's conversation comes back (#15385). */
export type ClosedSessionRecovery =
  | { kind: "reopen"; agentId: HelpPastSession["agentId"]; sessionId: string }
  // A listed agent whose conversation id this lane never learned (a fresh Codex
  // lane): the conversation is in past sessions, but not addressable from here.
  | { kind: "past-sessions" };

export const CLOSED_SESSION_REOPEN_LABEL = "Reopen";
export const CLOSED_SESSION_FIND_LABEL = "Past sessions…";

/**
 * A lane named the way a confirm or notice names it. A task title is free text, so
 * it is quoted the way every confirm quotes the entity it names, and given whole:
 * two tasks that share an opening would otherwise read the same. `Session N` is
 * already a name and reads wrong in quotes.
 */
function spokenLaneLabel(tab: HelpSessionTab | undefined): string {
  if (!tab) return "this session";
  return tab.fullTitle !== undefined ? `'${tab.fullTitle}'` : tab.label;
}

/**
 * The lane on screen, paused on a conversation main captured for it (#14981): no
 * terminal, and the agent a fresh start runs on, the one the conversation had.
 */
export interface PausedLane {
  workspaceId: string;
  slot: number;
  agentId: string;
  /** The conversation's exact id; empty when main recorded none (a lane still running on its host). */
  agentSessionId: string;
  /** Its assistant is still running on the host, so a restart stops it. */
  live: boolean;
}

interface PendingRestart {
  slot: number;
  /** Set when the request was for a paused lane rather than a running one. */
  paused: PausedLane | null;
  /** Asked from the paused screen's "Start new conversation", whose words the confirm keeps. */
  startsNew: boolean;
  /** What that screen saw of a stopped conversation it can't vouch for, so the body says that instead. */
  pastSessions: Exclude<PausedStartNewOptions["pastSessions"], "kept"> | null;
  /** The run a request from the terminal's own menu was for: a successor in the slot isn't it. */
  terminalId?: string;
}

/** How the paused screen's fresh start asks for a restart. */
type PausedLaneIdentity = Pick<PausedLane, "workspaceId" | "slot" | "agentId" | "agentSessionId">;

const pausedLaneKey = (p: PausedLaneIdentity) =>
  `${p.workspaceId}\u0000${p.slot}\u0000${p.agentId}\u0000${p.agentSessionId}`;

export interface PausedStartNewOptions {
  /**
   * `kept`: found by exact id in past sessions, so starting over loses nothing.
   * `not-found`: the whole listing was read and it isn't there. `unchecked`: the
   * lookup hadn't answered, failed, or couldn't read everything.
   */
  pastSessions: "kept" | "not-found" | "unchecked";
}

interface UseHelpSessionLanesOptions {
  panelRef: RefObject<HTMLElement | null>;
  activeSlot: number;
  activeWorkspaceId: string | null;
  terminalId: string | null;
  pausedLane: PausedLane | null;
  isOpen: boolean;
}

// The session-lane tab strip: its tab model, the select/close/restart handlers,
// and the discard confirms they share. Lane lifecycle stays with the controller
// registry and each lane's HelpSessionLaneRuntime.
export function useHelpSessionLanes({
  panelRef,
  activeSlot,
  activeWorkspaceId,
  terminalId,
  pausedLane,
  isOpen,
}: UseHelpSessionLanesOptions) {
  // The lane a restart is waiting on confirmation for. The header's overflow item,
  // every tab's own menu and the paused lane's own button share it, so the lane
  // that restarts is the one the request named rather than whichever is in front
  // when the user confirms.
  const [pendingRestart, setPendingRestart] = useState<PendingRestart | null>(null);
  // What the paused screen last established about its conversation, so a restart
  // from the header or a tab menu says no more than the screen's own button would.
  const pausedVerdictRef = useRef<{
    key: string;
    verdict: PausedStartNewOptions["pastSessions"];
  } | null>(null);
  // The re-read of past sessions a no-confirm fresh start is waiting on. Dropped
  // whenever the pause stops being what's on screen (another lane or project,
  // the panel closed, which clears the pause, or hidden, the global assistant,
  // the view parked for another project, or it unmounts) and when
  // Resume is pressed meanwhile, so a late answer acts on nothing.
  const startNewCheckRef = useRef<{ key: string } | null>(null);
  const pausedKeyInView = pausedLane ? pausedLaneKey(pausedLane) : null;
  const globalSelected = useHelpPanelStore((s) => s.globalSelected);
  const assistantHidden = useFocusStore((s) => s.gestureAssistantHidden);
  useEffect(
    () => () => {
      startNewCheckRef.current = null;
    },
    [pausedKeyInView, activeSlot, activeWorkspaceId, globalSelected, assistantHidden]
  );
  const cancelStartNewCheck = useCallback(() => {
    startNewCheckRef.current = null;
  }, []);
  // Switching projects parks this view with everything above unchanged.
  useEffect(() => window.electron?.app?.onViewCached?.(cancelStartNewCheck), [cancelStartNewCheck]);
  const notePausedPastSessions = useCallback(
    (paused: PausedLaneIdentity, verdict: PausedStartNewOptions["pastSessions"] | null) => {
      pausedVerdictRef.current = verdict ? { key: pausedLaneKey(paused), verdict } : null;
    },
    []
  );
  // The lane a tab's close is waiting on confirmation for (#12108). Only a
  // conversation the app can't bring back asks (#15385); every other close acts
  // at once and offers the way back instead.
  const [pendingCloseSlot, setPendingCloseSlot] = useState<number | null>(null);
  const [pendingCloseCost, setPendingCloseCost] = useState<PendingCloseCost | null>(null);

  // --- Parallel lanes (#12108) -------------------------------------------
  // One base for the strip's ids and the body named from them. Both ends have to
  // name the same ids and neither can hold a ref to the other, so the panel owns
  // the base and both sides derive from it.
  const tabIdBase = useId();
  const sessionBodyId = `${tabIdBase}-body`;
  const openSlots = useHelpPanelStore(useShallow(selectOpenSlots));
  const canOpenParallelSession = openSlots.length < MAX_ASSISTANT_SLOTS;
  const canStartSessionWithAgent = useHelpPanelStore((s) =>
    selectHasRoomForSession(s, activeWorkspaceId)
  );

  // Subscribed rather than read through `getState()` inside the panel-store selectors
  // below: a background lane that binds a terminal changes only this, and without the
  // subscription its tab kept the old terminal's state and name until something else
  // happened to re-render the panel.
  const laneTerminalIds = useHelpPanelStore(
    useShallow((s) => openSlots.map((slot) => s.sessions[slot]?.terminalId ?? null))
  );

  // Each lane's agent, so a strip holding more than one can tell them apart. A
  // tab restored for a captured conversation has no terminal yet; its capture
  // names the agent it will resume with.
  const laneAgentIds = useHelpPanelStore(
    useShallow((s) =>
      openSlots.map(
        (slot) =>
          s.sessions[slot]?.agentId ??
          (activeWorkspaceId
            ? s.hibernateSessions[assistantSlotKey(activeWorkspaceId, slot)]?.agentId
            : undefined) ??
          null
      )
    )
  );

  // The header's "Clear conversation" gate, per lane, so each tab's menu offers
  // the same item exactly where the overflow menu would for that lane. A paused
  // lane joins it below: only the lane on screen is peeked, so a background tab
  // offers it once it is selected.
  const laneIsLive = useHelpPanelStore(
    useShallow((s) =>
      openSlots.map((slot) => {
        const lane = selectSlot(s, slot);
        return Boolean(lane.terminalId && lane.agentId);
      })
    )
  );

  const laneAgentStates = usePanelStore(
    useShallow((s: ReturnType<typeof usePanelStore.getState>) =>
      laneTerminalIds.map((laneTerminalId) => {
        if (!laneTerminalId) return undefined;
        const panel = s.panelsById[laneTerminalId];
        return panel && isPtyPanel(panel) ? panel.agentState : undefined;
      })
    )
  );

  // The id MCP tools address each lane by, only while its terminal is up and its
  // agent hasn't exited (#18308): a launching, failed or stopped lane has none.
  const laneCopyableTerminalIds = usePanelStore(
    useShallow((s: ReturnType<typeof usePanelStore.getState>) =>
      laneTerminalIds.map((laneTerminalId, index) => {
        if (!laneTerminalId || !laneIsLive[index]) return null;
        const panel = s.panelsById[laneTerminalId];
        if (!panel || !isPtyPanel(panel)) return null;
        return panel.spawnStatus === "ready" &&
          panel.agentState !== "exited" &&
          panel.isRestarting !== true
          ? laneTerminalId
          : null;
      })
    )
  );

  // The agent's own name for each lane, through the same composition every other
  // title surface uses — identity echoes ("Claude Code"), user-locked titles and exited
  // agents all come back null and fall through to `Session N`. Selected as strings so
  // `useShallow` skips the render when an OSC update left every lane's task unchanged,
  // which is most of them: the spinner glyphs that churn the raw title are already gone.
  const showAgentTaskTitles = usePreferencesStore((s) => s.showAgentTaskTitles);
  const laneTaskTitles = usePanelStore(
    useShallow((s: ReturnType<typeof usePanelStore.getState>) =>
      laneTerminalIds.map((laneTerminalId) => {
        if (showAgentTaskTitles === false || !laneTerminalId) return null;
        const panel = s.panelsById[laneTerminalId];
        return panel && isPtyPanel(panel) ? getTerminalTaskTitle(panel) : null;
      })
    )
  );

  const sessionTabs = useMemo<HelpSessionTab[]>(
    () =>
      openSlots.map((slot, index) => {
        const task = trimSessionTabTitle(laneTaskTitles[index]);
        return {
          slot,
          // Numbered by SLOT, which is the lane's durable identity, rather than by
          // position in the strip. Position renumbers: closing the first of three
          // lanes used to rename the two behind it, so a conversation the user had
          // been calling "Session 3" silently became "Session 2" and the name they
          // navigated back to belonged to a different session. A gap at 2 is a much
          // smaller cost than a label that lies, and the gap closes on its own —
          // `openSlot` always takes the lowest free slot.
          //
          // A task title replaces the number rather than joining it: the strip is
          // narrow, and the number was only ever standing in for a name.
          label: task?.label ?? sessionSlotLabel(slot),
          fullTitle: task?.fullTitle,
          agentState: laneAgentStates[index],
          agentId: laneAgentIds[index] ?? null,
          canRestart: laneIsLive[index] || pausedLane?.slot === slot,
          isLive: laneIsLive[index],
          terminalId: laneCopyableTerminalIds[index] ?? null,
        };
      }),
    [
      openSlots,
      laneAgentStates,
      laneTaskTitles,
      laneAgentIds,
      laneIsLive,
      laneCopyableTerminalIds,
      pausedLane,
    ]
  );

  // The tabs discovery opened for a running assistant nobody had opened (#16495),
  // until one is on screen. Once its assistant has stopped, such a tab goes
  // again: what it held is a captured conversation, which gets no tab of its own.
  const discoveredLanesRef = useRef<{ workspaceId: string | null; slots: Set<number> }>({
    workspaceId: null,
    slots: new Set(),
  });
  // Bumped by every read of main's lanes, so only the latest one decides which
  // lanes are running: an older answer can't bring back a lane stopped since.
  const laneReadRef = useRef(0);

  // A lane on screen is in use, however it got there: a pick, a reveal, the
  // neighbour a close landed on. A closed tab is no longer one discovery opened.
  useEffect(() => {
    discoveredLanesRef.current.slots.delete(activeSlot);
  }, [activeSlot]);
  useEffect(() => {
    const { slots } = discoveredLanesRef.current;
    for (const slot of slots) if (!openSlots.includes(slot)) slots.delete(slot);
  }, [openSlots]);

  // Give a running lane nobody opened a tab, which takes it over when selected.
  const openDiscoveredLane = useCallback((workspaceId: string, slot: number) => {
    const store = useHelpPanelStore.getState();
    if (store.sessions[slot]) return;
    store.ensureSlot(slot);
    if (discoveredLanesRef.current.workspaceId !== workspaceId) {
      discoveredLanesRef.current = { workspaceId, slots: new Set() };
    }
    discoveredLanesRef.current.slots.add(slot);
  }, []);

  // Close the tab of each discovered lane whose assistant is no longer running.
  // Only the renderer's tab goes, never main's pointer, so the conversation stays
  // where it was. A lane on screen stays, and so does one a launch has claimed;
  // one with anything of its own (a terminal, a session, a conversation, a
  // launch under way) is the person's now.
  const hideStoppedDiscoveredLanes = useCallback(
    (workspaceId: string, running: ReadonlySet<number>) => {
      const discovered = discoveredLanesRef.current;
      if (discovered.workspaceId !== workspaceId) return;
      for (const slot of [...discovered.slots]) {
        if (running.has(slot)) continue;
        const state = useHelpPanelStore.getState();
        if (slot === state.activeSlot) continue;
        if (claimedHelpLaneKeys.has(assistantSlotKey(workspaceId, slot))) continue;
        discovered.slots.delete(slot);
        const lane = state.sessions[slot];
        if (
          !lane ||
          lane.terminalId ||
          lane.sessionId ||
          lane.conversationTouched ||
          acquireHelpSessionController(slot).getSnapshot().phase !== "idle"
        ) {
          continue;
        }
        releaseHelpSessionController(slot);
        state.closeSlot(slot);
      }
    },
    []
  );

  // Bring back the tabs for lanes in use when a view comes up cold (#12108): a
  // cold view starts at slot 0 alone. A lane in use is one whose assistant is
  // still running, or one captured from a view that went away with the panel
  // open in this run of the app, whose tabs the person had in front of them. A
  // lane that only holds a conversation from before (an earlier scheduled run's
  // slot, a lane from a previous run of the app) gets no tab (#16495), and the
  // reads leave its pointer in place. Nothing launches (or bills) until the user
  // asks: background lanes report `isOpen: false` to their controller, so
  // auto-launch can't fire behind the tab strip either.
  //
  // One-shot per workspace, and only while the view is genuinely cold — a
  // single, unbound lane — so it can never fight the user's own tab edits.
  const restoredLaneWorkspaceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeWorkspaceId || restoredLaneWorkspaceRef.current === activeWorkspaceId) return;
    if (openSlots.length > 1 || terminalId) return;
    let cancelled = false;
    laneReadRef.current += 1;
    const read = laneReadRef.current;
    readKeptLanes(activeWorkspaceId)
      .then((kept) => {
        // A missing binding degrades to the pre-lane behaviour rather than throwing.
        if (!kept || cancelled || restoredLaneWorkspaceRef.current === activeWorkspaceId) return;
        restoredLaneWorkspaceRef.current = activeWorkspaceId;
        const store = useHelpPanelStore.getState();
        const latest = read === laneReadRef.current;
        for (const lane of kept) {
          if (lane.live) {
            if (latest) openDiscoveredLane(activeWorkspaceId, lane.slot);
          } else if (lane.panelWasOpen) {
            store.ensureSlot(lane.slot);
          }
        }
      })
      .catch((err) => {
        logWarn("HelpPanel: failed to list pending hibernation lanes", err);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, openSlots.length, terminalId, openDiscoveredLane]);

  // A lane started with no view after this one came up, such as one a restart to
  // install an update resumes (#16753), gets its tab as the panel opens, as one
  // running at the cold read did. Only on an opening: the read above covered the
  // panel as it mounted.
  const wasOpenRef = useRef(isOpen);
  useEffect(() => {
    const opened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!opened || !activeWorkspaceId) return;
    let cancelled = false;
    laneReadRef.current += 1;
    const read = laneReadRef.current;
    readKeptLanes(activeWorkspaceId)
      .then((kept) => {
        if (!kept || cancelled || read !== laneReadRef.current) return;
        // As the latest read, it also settles the lanes an older one would have.
        const running = new Set(kept.filter((lane) => lane.live).map((lane) => lane.slot));
        for (const slot of running) openDiscoveredLane(activeWorkspaceId, slot);
        hideStoppedDiscoveredLanes(activeWorkspaceId, running);
      })
      .catch((err) => {
        logWarn("HelpPanel: failed to list running lanes as the panel opened", err);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeWorkspaceId, openDiscoveredLane, hideStoppedDiscoveredLanes]);

  // A schedule's Assistant (#16169) is started by main, with no view: as its
  // run is recorded, its lane gets a tab here too, which takes it over when
  // opened. When the run ends, a tab this opened that nobody used goes again
  // (#16495). A lane the person opened is never closed or replaced, and hiding
  // one leaves its conversation where it is.
  useEffect(() => {
    // Optional-chained like the lane listing: a missing binding adds no tabs.
    if (!activeWorkspaceId || !window.electron?.events?.on) return;
    let disposed = false;
    const unsubscribe = schedulesClient.onRunsChanged(({ projectId }) => {
      if (projectId !== activeWorkspaceId) return;
      laneReadRef.current += 1;
      const read = laneReadRef.current;
      readKeptLanes(activeWorkspaceId)
        .then((kept) => {
          if (!kept || disposed || read !== laneReadRef.current) return;
          const running = new Set(kept.filter((lane) => lane.live).map((lane) => lane.slot));
          for (const slot of running) openDiscoveredLane(activeWorkspaceId, slot);
          hideStoppedDiscoveredLanes(activeWorkspaceId, running);
        })
        .catch((err) => {
          logWarn("HelpPanel: failed to list lanes after a scheduled run changed", err);
        });
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [activeWorkspaceId, openDiscoveredLane, hideStoppedDiscoveredLanes]);

  const handleOpenParallelSession = useCallback((preferred?: number): number | null => {
    const slot = useHelpPanelStore.getState().openSlot(preferred);
    if (slot === null) return null;
    useHelpPanelStore.getState().setOpen(true);
    useHelpPanelStore.getState().requestFocus();
    return slot;
  }, []);

  // One session on a named agent (#13442); the default stays where it is.
  const handleOpenSessionWithAgent = useCallback((pickedAgentId: string) => {
    void actionService.dispatch(
      "help.newSessionWithAgent",
      { agentId: pickedAgentId },
      { source: "user" }
    );
  }, []);

  const handleSelectSlot = useCallback((slot: number) => {
    useHelpPanelStore.getState().setActiveSlot(slot);
    // A lane's xterm was hidden while it was in the background, so it has no
    // trustworthy geometry until it is measured on screen. `requestFocus`
    // drives HelpPanel's existing reveal path, which fits and repaints before
    // handing it the caret — the same treatment a panel reveal gets.
    useHelpPanelStore.getState().requestFocus();
  }, []);

  /**
   * What closing this lane would end, read at the moment of the close. The
   * conversation id is the AGENT'S (what `help.resumePastSession` takes), not the
   * lane's provisioning `sessionId`: a live lane carries it on its terminal from
   * spawn (minted for Claude, carried over for a resumed lane), a dormant tab in
   * its captured resume entry. A fresh Codex lane has none until a capture.
   */
  const readLaneForClose = useCallback(
    (slot: number) => {
      const state = useHelpPanelStore.getState();
      const lane = selectSlot(state, slot);
      const panel = lane.terminalId
        ? usePanelStore.getState().panelsById[lane.terminalId]
        : undefined;
      const pty = panel && isPtyPanel(panel) ? panel : undefined;
      const captured =
        !lane.terminalId && activeWorkspaceId
          ? state.hibernateSessions[assistantSlotKey(activeWorkspaceId, slot)]
          : undefined;
      const agentId = lane.agentId ?? captured?.agentId ?? null;
      const working =
        pty?.agentState !== undefined && CLOSE_CONFIRM_AGENT_STATES.has(pty.agentState);
      // A working agent has a conversation even when the touched latch, which
      // only watches the lane on screen, never saw it start.
      const hasConversation = lane.conversationTouched || Boolean(captured) || working;
      const conversationId = pty?.agentSessionId || captured?.sessionId || null;
      const recovery: ClosedSessionRecovery | null =
        hasConversation && isListedAssistantAgent(agentId)
          ? conversationId
            ? { kind: "reopen", agentId, sessionId: conversationId }
            : { kind: "past-sessions" }
          : null;
      return {
        agentId,
        working,
        dormant: Boolean(captured),
        // Ending it costs something the app can't give back. A working agent
        // alone doesn't ask: Reopen brings its conversation back, and "working"
        // is a guess from PTY output that a resume's transcript redraw also
        // trips, which made the same close ask one time and not the next.
        needsConfirm: hasConversation && recovery === null,
        recovery,
      };
    },
    [activeWorkspaceId]
  );

  const reopenClosedSession = useCallback((recovery: ClosedSessionRecovery) => {
    void (async () => {
      if (recovery.kind === "reopen") {
        const result = await actionService.dispatch<{ outcome: HelpPastSessionPickOutcome }>(
          "help.resumePastSession",
          { agentId: recovery.agentId, sessionId: recovery.sessionId },
          { source: "user" }
        );
        // Every tab filled again since the close: the picker asks which one to
        // give up rather than this replacing one unasked.
        if (!result.ok || result.result?.outcome !== "lanes-full") return;
      }
      await actionService.dispatch("help.resumePastSession", undefined, { source: "user" });
    })();
  }, []);

  const closeSlotNow = useCallback(
    (slot: number) => {
      // Closing a tab ends its session or discards its conversation, both
      // refused by the host from a window without control (#18396): the tab
      // stays, under the panel's offer to take control.
      if (isHelpControlHeld(activeWorkspaceId)) return;
      const state = useHelpPanelStore.getState();
      const lane = state.sessions[slot];
      // Read before the teardown below discards the lane's resume pointer.
      const { recovery } = readLaneForClose(slot);
      const label = spokenLaneLabel(sessionTabs.find((tab) => tab.slot === slot));
      const isLastLane = !selectOpenSlots(state).some((open) => open !== slot);
      // Revoke and kill BEFORE dropping the lane. `stop()` only disarms
      // listeners — it deliberately does not end the session — so releasing the
      // controller first would strand a live agent with nothing to shut it down.
      if (lane?.terminalId || lane?.sessionId) {
        // Whether the panel slides out is the controller's call, made in one
        // place for every stop path: it stays on screen while any other lane is
        // open, and closes only for the last one — where the close is
        // load-bearing, because `closeSlot` recreates an empty slot 0 whose fresh
        // controller would auto-launch straight back into a session the user just
        // ended if the panel stayed open.
        acquireHelpSessionController(slot).endSession();
      } else if (activeWorkspaceId) {
        // A dormant tab — one restored for a conversation nothing has resumed
        // yet — has no session to end, but closing it is still the user
        // discarding that conversation, so both of its pointers must go too:
        // main's, and the renderer's own hibernate mirror, which a later launch
        // into the reused slot would otherwise resume (#13205).
        state.clearHibernateSession(activeWorkspaceId, slot);
        const discarded = window.electron.help.discardConversation?.(activeWorkspaceId, slot);
        if (discarded) {
          safeFireAndForget(quietDrivenElsewhere(discarded, "Discard closed tab"), {
            context: "HelpPanel.closeSlot discard",
          });
        }
      }
      // An unbound last lane — dormant, or closed mid-launch before anything
      // bound — never reaches `endSession`'s slide-out, but the recreated slot 0
      // still gets a fresh controller that would auto-launch into the open panel.
      if (isLastLane) state.setOpen(false);
      releaseHelpSessionController(slot);
      state.closeSlot(slot);

      if (!recovery || !activeWorkspaceId) return;
      // A toast for every close, not a strip inside the panel: the strip sat
      // under the terminal where it went unseen, and the last lane's close slides
      // the panel away with it, so the way back needs one place that is always
      // in view.
      notify({
        type: "info",
        title: `${label} closed`,
        message: "Its conversation stays in past sessions",
        priority: "high",
        transient: true,
        duration: UNDO_TOAST_DURATION_MS,
        // A way back held behind quiet hours would expire unseen, the same
        // reason an Undo toast is urgent by default.
        urgent: true,
        context: { eventKind: "uiFeedback" },
        action: {
          label:
            recovery.kind === "reopen" ? CLOSED_SESSION_REOPEN_LABEL : CLOSED_SESSION_FIND_LABEL,
          onClick: () => reopenClosedSession(recovery),
        },
      });
    },
    [activeWorkspaceId, readLaneForClose, sessionTabs, reopenClosedSession]
  );

  // Same "something to lose" gate the Stop control uses, but evaluated against
  // the lane BEING RESTARTED rather than the one on screen — a background lane
  // is exactly where a working agent goes unnoticed.
  const laneNeedsDiscardConfirm = useCallback((slot: number) => {
    const lane = selectSlot(useHelpPanelStore.getState(), slot);
    if (lane.conversationTouched) return true;
    if (!lane.terminalId) return false;
    const panel = usePanelStore.getState().panelsById[lane.terminalId];
    const agentState = panel && isPtyPanel(panel) ? panel.agentState : undefined;
    return agentState !== undefined && CLOSE_CONFIRM_AGENT_STATES.has(agentState);
  }, []);

  const handleCloseSlot = useCallback(
    (slot: number) => {
      // No confirm for a close the host would refuse (#18396); the panel's
      // banner says why and offers control.
      if (isHelpControlHeld(activeWorkspaceId)) return;
      const lane = readLaneForClose(slot);
      if (lane.needsConfirm) {
        setPendingCloseCost({
          working: lane.working,
          agentId: lane.agentId,
          dormant: lane.dormant,
          sole: sessionTabs.length === 1,
        });
        setPendingCloseSlot(slot);
        return;
      }
      closeSlotNow(slot);
    },
    [activeWorkspaceId, readLaneForClose, closeSlotNow, sessionTabs]
  );

  const handleConfirmCloseSlot = useCallback(() => {
    const slot = pendingCloseSlot;
    setPendingCloseSlot(null);
    if (slot !== null) closeSlotNow(slot);
  }, [pendingCloseSlot, closeSlotNow]);

  const handleCancelCloseSlot = useCallback(() => {
    setPendingCloseSlot(null);
  }, []);

  const pendingCloseLabel = spokenLaneLabel(
    pendingCloseSlot === null ? undefined : sessionTabs.find((tab) => tab.slot === pendingCloseSlot)
  );

  // Read at call time rather than from the render that offered the item: a
  // confirm can outlive its lane, and acquiring a controller for a closed slot
  // would mint one with nothing to run. A paused request also has to find the
  // pause it was asked about still in view: a lane resumed meanwhile, or a pause
  // this view no longer sees, is not what the user agreed to throw away.
  const restartSlotNow = useCallback(
    (slot: number, paused: PausedLane | null, terminalId?: string) => {
      const lane = selectSlot(useHelpPanelStore.getState(), slot);
      if (terminalId !== undefined && lane.terminalId !== terminalId) return;
      if (paused) {
        if (
          lane.terminalId ||
          pausedLane?.slot !== slot ||
          pausedLane.workspaceId !== paused.workspaceId ||
          pausedLane.agentId !== paused.agentId ||
          pausedLane.agentSessionId !== paused.agentSessionId
        ) {
          return;
        }
        const controller = acquireHelpSessionController(slot);
        if (paused.live) {
          // Still running on its host: the confirm said the agent stops.
          controller.newSession(paused.agentId);
        } else {
          // Vacant-only and naming the pause it replaces, so main refuses under the
          // lane lock if another window resumed this conversation, or moved the
          // lane on to a newer one, since this view last looked. The pointer goes
          // when the new session spawns.
          controller.launch({
            ...freshSessionLaunch(paused.agentId),
            ...(paused.agentSessionId
              ? {
                  expectKept: { agentId: paused.agentId, agentSessionId: paused.agentSessionId },
                }
              : {}),
          });
        }
        return;
      }
      if (!lane.terminalId || !lane.agentId) return;
      acquireHelpSessionController(slot).newSession();
    },
    [pausedLane]
  );
  // The latest one, for a restart decided after an await: it checks the pause
  // against the lane as it is then, not as it was at the click.
  const restartSlotNowRef = useRef(restartSlotNow);
  useEffect(() => {
    restartSlotNowRef.current = restartSlotNow;
  }, [restartSlotNow]);

  const handleRestartSlot = useCallback(
    (slot: number, startNew?: PausedStartNewOptions) => {
      if (isHelpControlHeld(activeWorkspaceId)) return;
      const lane = selectSlot(useHelpPanelStore.getState(), slot);
      if (!lane.terminalId && pausedLane?.slot === slot) {
        // A stopped conversation the paused screen found in past sessions is one
        // pick away there, so starting over loses nothing and doesn't ask. One still
        // running stops, and one nobody saw listed may have nowhere to come back from.
        const seen = pausedVerdictRef.current;
        const verdict =
          startNew?.pastSessions ??
          (seen && seen.key === pausedLaneKey(pausedLane) ? seen.verdict : "unchecked");
        if (startNew && verdict === "kept" && !pausedLane.live) {
          // Read once more at the click: what the screen last saw can have
          // slipped out of the listing since, and a start main then refuses
          // has already moved the lane's pointer on (#14981).
          const asked = pausedLane;
          const askedKey = pausedLaneKey(asked);
          if (startNewCheckRef.current?.key === askedKey) return;
          const check = { key: askedKey };
          startNewCheckRef.current = check;
          void lookUpPastSession(asked.workspaceId, asked.agentId, asked.agentSessionId)
            .catch((): { status: "unknown" } => ({ status: "unknown" }))
            .then((found) => {
              // The pause left view, or the panel went, while the read was out.
              if (startNewCheckRef.current !== check) return;
              startNewCheckRef.current = null;
              // Acted on as the lane stands now: a pause gone meanwhile restarts nothing.
              if (found.status === "found") {
                restartSlotNowRef.current(slot, asked);
                return;
              }
              setPendingRestart({
                slot,
                paused: asked,
                startsNew: true,
                pastSessions: found.status === "missing" ? "not-found" : "unchecked",
              });
            });
          return;
        }
        setPendingRestart({
          slot,
          paused: pausedLane,
          startsNew: startNew !== undefined,
          pastSessions: verdict === "kept" ? null : verdict,
        });
        return;
      }
      if (!lane.terminalId || !lane.agentId) return;
      if (laneNeedsDiscardConfirm(slot)) {
        setPendingRestart({ slot, paused: null, startsNew: false, pastSessions: null });
        return;
      }
      restartSlotNow(slot, null);
    },
    [activeWorkspaceId, pausedLane, laneNeedsDiscardConfirm, restartSlotNow]
  );

  // The header's overflow item and the revoked-session banner act on the lane on screen.
  const handleRestartActiveSlot = useCallback(
    () => handleRestartSlot(activeSlot),
    [handleRestartSlot, activeSlot]
  );

  const handleStartNewFromPause = useCallback(
    (options: PausedStartNewOptions) => handleRestartSlot(activeSlot, options),
    [handleRestartSlot, activeSlot]
  );

  // The terminal's own menu: bound to the run it was opened on, wherever the lane is now.
  const handleRestartLaneRun = useCallback(
    (slot: number, terminalId: string) => {
      if (isHelpControlHeld(activeWorkspaceId)) return;
      const lane = selectSlot(useHelpPanelStore.getState(), slot);
      if (lane.terminalId !== terminalId || !lane.agentId) return;
      if (laneNeedsDiscardConfirm(slot)) {
        setPendingRestart({ slot, paused: null, startsNew: false, pastSessions: null, terminalId });
        return;
      }
      restartSlotNow(slot, null, terminalId);
    },
    [activeWorkspaceId, laneNeedsDiscardConfirm, restartSlotNow]
  );

  const handleConfirmRestartSlot = useCallback(() => {
    const pending = pendingRestart;
    setPendingRestart(null);
    if (pending) restartSlotNow(pending.slot, pending.paused, pending.terminalId);
  }, [pendingRestart, restartSlotNow]);

  const handleCancelRestartSlot = useCallback(() => {
    setPendingRestart(null);
  }, []);

  // Both confirms hand focus back to the strip's picker, the one control that stands
  // for every lane and outlives any of them.
  const resolveSessionPicker = useCallback(
    () => panelRef.current?.querySelector<HTMLElement>("[data-session-picker]") ?? null,
    [panelRef]
  );
  const resolveRestartFocusTarget = resolveSessionPicker;
  const resolveCloseFocusTarget = resolveSessionPicker;

  return {
    tabIdBase,
    sessionBodyId,
    openSlots,
    canOpenParallelSession,
    canStartSessionWithAgent,
    sessionTabs,
    handleOpenParallelSession,
    handleOpenSessionWithAgent,
    handleSelectSlot,
    handleCloseSlot,
    handleRestartSlot,
    handleRestartActiveSlot,
    handleRestartLaneRun,
    pendingRestartSlot: pendingRestart?.slot ?? null,
    pendingRestartPaused: pendingRestart?.paused ?? null,
    pendingRestartStartsNew: pendingRestart?.startsNew ?? false,
    pendingRestartPastSessions: pendingRestart?.pastSessions ?? null,
    handleStartNewFromPause,
    cancelStartNewCheck,
    notePausedPastSessions,
    handleConfirmRestartSlot,
    handleCancelRestartSlot,
    resolveRestartFocusTarget,
    pendingCloseSlot,
    pendingCloseLabel,
    pendingCloseCost,
    handleConfirmCloseSlot,
    handleCancelCloseSlot,
    resolveCloseFocusTarget,
  };
}
