import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import { Globe } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/Callout";
import { getViewHostId } from "@/hooks/useHostConnection";
import { isProjectViewCached, subscribeProjectViewLifecycle } from "@/lib/viewCacheState";
import { GlobalAssistantTerminal } from "@/components/HelpPanel/GlobalAssistantTerminal";
import { HelpLaunchingState } from "@/components/HelpPanel/HelpLaunchingState";
import { refocusStartAfterCancel } from "@/components/HelpPanel/refocusStartAfterCancel";
import { useAssistantSendFailure } from "@/components/HelpPanel/useAssistantSendFailure";
import { useGlobalAssistant } from "@/components/HelpPanel/useGlobalAssistant";
import { useGlobalAssistantSessions } from "@/components/HelpPanel/useGlobalAssistantSessions";
import {
  GlobalSessionTabs,
  globalSessionPanelId,
  globalSessionTabId,
} from "@/components/HelpPanel/GlobalSessionTabs";
import {
  GLOBAL_ASSISTANT_SLOT,
  type GlobalAssistantSlot,
} from "@shared/config/globalAssistantSessions";
import { useGlobalAssistantIdentity } from "@/store/assistantIdentityStore";
import { displayIdentityLabel } from "@shared/utils/displayIdentity";
import { isBuiltInAgentId } from "@shared/config/agentIds";
import { isSameAssistantRun } from "@shared/types/agentDirectory";
import type { GlobalAssistantInputStamp, GlobalAssistantView } from "@shared/types/ipc/help";
import { CanopyAssistantPaneFrame, CanopyAssistantPaneHead } from "./CanopyAssistantList";
import type { CanopyAssistantItem } from "./canopyAssistants";

function subscribeViewCache(onChange: () => void): () => void {
  return subscribeProjectViewLifecycle(() => onChange());
}

/** Escape here is the agent's or its composer's: it must not also close Canopy around them. */
function keepEscape(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key === "Escape") event.stopPropagation();
}

/**
 * The session the dock shows (#18462): the one the person picked while it
 * stays open, else the one coordinating, else the first. Never the directory's
 * order, so a reorder doesn't move it. A handover is told one session at a
 * time, so while none or two say they coordinate, the session already shown
 * keeps the dock if it is still open.
 */
export function dockedGlobalSlot(
  sessions: readonly GlobalAssistantView[],
  picked: GlobalAssistantSlot | null,
  shown: GlobalAssistantSlot
): GlobalAssistantSlot {
  const open = sessions.filter((session) => session.occupied);
  const isOpen = (slot: GlobalAssistantSlot) => open.some((session) => session.slot === slot);
  if (picked !== null && isOpen(picked)) return picked;
  const coordinators = open.filter((session) => session.coordinating);
  if (coordinators.length === 1) return coordinators[0]!.slot;
  if (isOpen(shown) && (coordinators.length === 0 || coordinators.some((c) => c.slot === shown))) {
    return shown;
  }
  return coordinators[0]?.slot ?? open[0]?.slot ?? GLOBAL_ASSISTANT_SLOT;
}

/**
 * This machine's global Daintree Assistant in Canopy (#16214): docked beside
 * the selected agent, or in the pane when its own row is selected. The view
 * attaches while it is shown and types under the input it holds, as the
 * Assistant panel does; input the panel behind Canopy holds comes here and
 * goes back to it, and input another window holds is only taken by asking.
 * Nothing starts it but the person pressing Start. Of a machine's
 * sessions (#18142) the dock follows the coordinating one unless the person
 * picks another (#18462); a selected row shows its own.
 */
export function CanopyGlobalAssistant({
  item,
  followsRow = false,
  candidates,
  refusal,
  workOf,
  onOpen,
  onShowWork,
}: {
  /** The directory's row for this machine's global assistant, while it lists one. */
  item: CanopyAssistantItem | null;
  /**
   * The row was selected, so the session it names is the one shown. Docked,
   * the session shown stays put whatever order the directory lists them in.
   */
  followsRow?: boolean;
  /** Docked, every row of this machine's global sessions: the one on screen heads the dock. */
  candidates?: readonly CanopyAssistantItem[];
  /** Why the last "Open in Assistant" didn't, in words, and for which assistant. */
  refusal: { id: string; text: string } | null;
  /** The assistant whose work the inbox is narrowed to, if any. */
  workOf: string | null;
  onOpen: (item: CanopyAssistantItem) => void;
  onShowWork: (item: CanopyAssistantItem) => void;
}) {
  const viewCached = useSyncExternalStore(subscribeViewCache, isProjectViewCached);
  // A window bound to another host reaches that host's assistants, not this one's.
  const boundElsewhere = getViewHostId() !== null;
  const identity = useGlobalAssistantIdentity();
  const shown = !viewCached && !boundElsewhere;
  // Listened to while docked as well, so picking the row never waits on a read
  // and the stream already open for the same session is kept.
  const sessions = useGlobalAssistantSessions(shown);
  const row = followsRow ? (item?.subject ?? null) : null;
  // A selected row shows only the session running its exact run: never the
  // other session, nor a successor in the same one, under it.
  const rowSlot =
    row === null
      ? undefined
      : sessions?.find(
          (session) =>
            session.phase === "running" &&
            session.subject?.terminalId === row.terminalId &&
            session.subject.incarnation === row.incarnation
        )?.slot;
  // Docked, a pick holds only while its session stays open: one that closes
  // is let go, so the dock doesn't jump back to it if it opens again.
  const [picked, setPicked] = useState<GlobalAssistantSlot | null>(null);
  if (
    picked !== null &&
    sessions !== null &&
    !sessions.some((session) => session.slot === picked && session.occupied)
  ) {
    setPicked(null);
  }
  // The session the dock last settled on, held through a handover's gap.
  const [docked, setDocked] = useState<GlobalAssistantSlot>(GLOBAL_ASSISTANT_SLOT);
  const dockedNow = sessions !== null ? dockedGlobalSlot(sessions, picked, docked) : docked;
  if (row === null && dockedNow !== docked) setDocked(dockedNow);
  const slot = row !== null ? (rowSlot ?? GLOBAL_ASSISTANT_SLOT) : dockedNow;
  // Docked, nothing attaches until the sessions are known, so it never opens
  // the first session's stream only to move to the coordinator's.
  const resolved = row === null ? sessions !== null : rowSlot !== undefined;
  const { view, attachmentId, error, start, claimInput, cancelLaunch } = useGlobalAssistant(
    shown && resolved,
    undefined,
    true,
    slot
  );
  // Its run is no session's, or a second session stopped under it: over, and
  // nothing restarts it from here.
  // Docked, a session that stops hands the dock back to the coordinator instead.
  const rowGone = row !== null && !resolved && sessions !== null;
  const vacated =
    rowGone || (row !== null && slot !== GLOBAL_ASSISTANT_SLOT && view !== null && !view.occupied);
  // Docked, the person can switch between the sessions once more than one is open.
  const tabsId = useId();
  const openSessions = sessions?.filter((session) => session.occupied) ?? [];
  const tabsShown = row === null && !boundElsewhere && openSessions.length > 1;
  // The generation a Start was pressed at. A Cancel moves the generation on,
  // so Start is offered again at once, before the stopped launch has wound down.
  // Kept per session, so switching sessions mid-start never disables another's Start.
  const [startedAt, setStartedAt] = useState<{ slot: number; generation: number } | null>(null);
  const generation = view?.generation ?? 0;
  const starting = startedAt?.slot === slot && startedAt.generation === generation;
  const rootRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);

  const subject = view?.phase === "running" ? (view.subject ?? null) : null;
  const holdsInput = attachmentId !== null && view?.inputOwner === attachmentId;
  const stamp: GlobalAssistantInputStamp | null =
    holdsInput && attachmentId !== null && view
      ? { attachmentId, inputEpoch: view.inputEpoch }
      : null;
  // Keyed by the input it types under, as the Assistant panel's is: taking or
  // losing input opens a fresh stream, and anything queued under the old is refused.
  const paneKey = subject
    ? `${subject.terminalId}:${subject.incarnation}:${stamp ? stamp.inputEpoch : "read"}`
    : null;
  const runKey = subject ? `${subject.terminalId}:${subject.incarnation}` : null;
  const { failure: sendFailure, start: startSend } = useAssistantSendFailure(runKey);
  const agentId = view?.agentId ?? null;
  const composerAgentId = agentId && isBuiltInAgentId(agentId) ? agentId : undefined;
  // The directory's row only for the run on screen: a read from before a restart names the last one.
  const shownItem =
    (followsRow || !candidates ? (item ? [item] : []) : candidates).find((each) =>
      isSameAssistantRun(each.subject, subject)
    ) ?? null;

  // Taking input remounts the terminal under it, which drops the pressed
  // button; the keyboard follows to the composer, once: a later remount (a
  // handover moving the dock) never takes the keyboard back to it.
  const [focusAsk, setFocusAsk] = useState(0);
  const focusedAskRef = useRef(0);
  // Each Take input, so one answered after the person moved to another session focuses nothing.
  const claimRef = useRef(0);
  useEffect(() => {
    if (focusAsk === 0 || focusAsk === focusedAskRef.current) return;
    let frame = 0;
    const attempt = (tries: number) => {
      const editor = rootRef.current?.querySelector<HTMLElement>(".cm-content");
      if (editor) {
        focusedAskRef.current = focusAsk;
        editor.focus({ preventScroll: true });
        return;
      }
      if (tries < 60) frame = requestAnimationFrame(() => attempt(tries + 1));
    };
    frame = requestAnimationFrame(() => attempt(0));
    return () => cancelAnimationFrame(frame);
  }, [focusAsk, paneKey]);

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

  const handleCancelLaunch = () => {
    refocusStartAfterCancel(
      () => cancelLaunch(generation),
      () => startRef.current
    );
  };

  const terminal =
    subject !== null && paneKey !== null && view !== null ? (
      <div className="contents" onKeyDown={keepEscape}>
        <GlobalAssistantTerminal
          key={paneKey}
          subject={subject}
          stamp={stamp}
          agentId={composerAgentId}
          inputOwner={view.inputOwner}
          sendFailure={sendFailure}
          startSend={startSend}
          canClaimInput={attachmentId !== null}
          onClaimInput={() => {
            const asked = ++claimRef.current;
            void claimInput().then((claimed) => {
              if (claimed && claimRef.current === asked) setFocusAsk((ask) => ask + 1);
            });
          }}
        />
      </div>
    ) : null;

  const errorCallout = error !== null && (
    <div className="shrink-0 pb-2">
      <Callout severity="error" size="compact" title="Global assistant">
        {error}
      </Callout>
    </div>
  );

  // One tree whatever is known: the session's frame keeps its place, so the
  // directory's row arriving after the stream opened never reopens it.
  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col"
      data-testid="canopy-global-assistant"
      // Focus here hands prompt history to this composer, not the run's reply beside it.
      data-prompt-history-host=""
    >
      {errorCallout}
      {shownItem !== null ? (
        <CanopyAssistantPaneHead
          item={shownItem}
          refusal={refusal?.id === shownItem.id ? refusal.text : null}
          onOpen={() => onOpen(shownItem)}
          showingWork={workOf === shownItem.id}
          onShowWork={() => onShowWork(shownItem)}
        />
      ) : (
        // Until the directory lists the run on screen, or while none runs.
        <div className="flex h-9 min-w-0 shrink-0 items-center gap-2 px-1 text-xs select-none">
          <span className="min-w-0 shrink-0 font-medium text-text-primary">
            {/* The store holds the bound host's personas, not this machine's. */}
            {boundElsewhere
              ? "Daintree Assistant"
              : displayIdentityLabel(identity, "Daintree Assistant")}
          </span>
          <span className="min-w-0 flex-1 truncate text-text-secondary">Global</span>
        </div>
      )}
      {tabsShown && (
        <GlobalSessionTabs
          idBase={tabsId}
          // Only open sessions: a vacant first one is started from the Assistant panel.
          sessions={openSessions}
          shownSlot={slot}
          onSelect={(next) => {
            // A composer focus pending or still being claimed was asked for under the last session.
            focusedAskRef.current = focusAsk;
            claimRef.current += 1;
            setPicked(next);
          }}
        />
      )}
      <CanopyAssistantPaneFrame
        id={tabsShown ? globalSessionPanelId(tabsId) : undefined}
        role={tabsShown ? "tabpanel" : undefined}
        aria-labelledby={tabsShown ? globalSessionTabId(tabsId, slot) : undefined}
      >
        {boundElsewhere ? (
          <p className="px-6 py-8 text-center text-xs text-text-secondary">
            This window runs on another host. Open the global assistant from a window on this
            machine.
          </p>
        ) : rowGone || (view !== null && vacated) ? (
          <p className="px-6 py-8 text-center text-xs text-text-secondary">
            This global assistant session has ended
          </p>
        ) : view === null ? (
          <div className="flex-1" aria-busy="true" />
        ) : view.phase === "absent" ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
            <p className="max-w-[34ch] text-sm text-text-secondary">
              Start it to direct these agents from here. It picks up its last conversation when
              there is one.
            </p>
            <Button
              ref={startRef}
              type="button"
              variant="outline"
              onClick={() => void handleStart()}
              disabled={starting}
              data-testid="canopy-global-start"
            >
              <Globe aria-hidden="true" />
              Start global assistant
            </Button>
          </div>
        ) : view.phase === "launching" ? (
          // Keyed by the session's launch, so a new one counts its wait afresh.
          <HelpLaunchingState
            key={`${slot}:${view.generation}`}
            phase="launching"
            isLoading
            onCancel={handleCancelLaunch}
          />
        ) : terminal === null ? (
          // Running with no terminal to watch: its PTY is being brought back, or couldn't be.
          <p role="status" className="px-6 py-8 text-center text-xs text-text-secondary">
            The global assistant's terminal isn't available. Clear the conversation from the
            Assistant panel if it doesn't come back.
          </p>
        ) : (
          terminal
        )}
      </CanopyAssistantPaneFrame>
    </div>
  );
}
