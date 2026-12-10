import { useEffect, useState, useSyncExternalStore, type PointerEvent, type Ref } from "react";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import { useShallow } from "zustand/react/shallow";
import { FolderClock, Play, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { TRASH_TTL_SECONDS } from "@/components/Layout/trashCountdown";
import { InlineStatusBanner } from "@/components/Terminal/InlineStatusBanner";
import { FindCodexSessionAction } from "@/components/Terminal/FindCodexSessionAction";
import { getAgentConfig } from "@/config/agents";
import { usePanelStore } from "@/store/panelStore";
import { useHostConnectionStore } from "@/store/hostConnectionStore";
import { isRemoteWindow } from "@/hooks/useHostPlatform";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { isProjectViewObservable, subscribeProjectViewObservability } from "@/lib/viewCacheState";
import {
  clearBulkResumeOutcome,
  closableHeldIds,
  closeHeldPanes,
  getBulkResumeOutcome,
  heldForHostEndIds,
  launchFromRestoreRecovery,
  resumeAllHeldForHostEnd,
  subscribeBulkResumeOutcomes,
  type RestoreRecoveryChoice,
  type RestoreRecoveryLaunchResult,
} from "@/services/terminal/restoreRecoveryLaunch";
import { isPtyPanel, type PanelHostEnd, type RestoreRecoveryReason } from "@shared/types/panel";
import { resolveResumeOnRestart } from "@shared/types/agentSettings";
import { resolveConversationSearchCwd } from "@/utils/restoreRecovery";
import { isWithinDirectory } from "@/utils/stateHydration/coldLaunchTarget";
import { useWorktreeStoreOptional } from "@/hooks/useWorktreeStore";
import { formatRelativeTime } from "@/lib/formatRelativeTime";
import { pluralize } from "@/lib/pluralize";

interface RecoveryCopy {
  title: string;
  description: string;
}

const HOST_END_HOLD_SENTENCE =
  "Agents it stopped wait here instead of all resuming at once. Resume its conversation or start a new one.";

/**
 * What the crash record saw, quoted rather than explained (#14382). In a
 * remote window it was the host's Daintree that ended, not this machine's
 * (#14368), so it says which.
 */
function describeHostEnd(hostEnd: PanelHostEnd, now: number, hostName?: string): string {
  const when = formatRelativeTime(hostEnd.at, now);
  const beats =
    hostEnd.missedBeats !== undefined
      ? ` after ${pluralize(hostEnd.missedBeats, "missed heartbeat")}`
      : "";
  const seen =
    hostEnd.cause === "watchdog-deadlock"
      ? hostName
        ? `${hostName}'s watchdog stopped Daintree ${when}${beats}, while this agent was running.`
        : `Daintree's watchdog stopped the app ${when}${beats}, while this agent was running.`
      : `${hostName ? `Daintree on ${hostName}` : "Daintree"} was last seen running ${when} and ended without shutting down, while this agent was running.`;
  return `${seen} ${HOST_END_HOLD_SENTENCE}`;
}

// Says what restore saw and what is left to choose. Never "lost": the
// conversation is still there, restore just wouldn't guess which one it was.
const REASON_COPY: Record<RestoreRecoveryReason, RecoveryCopy> = {
  "sibling-owns-session-id": {
    title: "Conversation already open in another panel",
    description:
      "Another panel restored this conversation, so this one waited instead of opening it twice. Pick a conversation for this panel, or start a new one.",
  },
  "sibling-owns-resume-latest-slot": {
    title: "Choose this panel's conversation",
    description:
      "Several panels began in the same folder without a saved conversation, so restore couldn't tell which one was this panel's.",
  },
  "session-unresolved": {
    title: "Choose this panel's conversation",
    description:
      "This panel now works in another worktree and had no saved conversation, so restore couldn't name it safely.",
  },
  "destination-unavailable": {
    title: "Choose how this panel continues",
    description: "Resume its conversation or start a new one.",
  },
  "resume-deferred": {
    title: "Not resumed after restart",
    description:
      "Agents wait to be started after a restart, as set in Settings > General > Startup. Resume its conversation or start a new one.",
  },
  "held-by-plugin": {
    title: "Not resumed after restart",
    description:
      "The plugin that started this agent asked for it to wait after a restart. Resume its conversation or start a new one.",
  },
  "held-on-restart": {
    title: "Not resumed after restart",
    description:
      "This agent was set to wait after a restart instead of resuming. Resume its conversation or start a new one.",
  },
  "host-ended-uncleanly": {
    title: "Not resumed after Daintree was stopped",
    description: `Daintree was stopped while this agent was running. ${HOST_END_HOLD_SENTENCE}`,
  },
};

const RESUMES_ON_FOCUS_COPY: RecoveryCopy = {
  title: "Resumes when you focus this panel",
  description:
    "Agents resume one at a time after a restart, as each panel is focused, as set in Settings > General > Startup.",
};

// Restore holds a pane here both when the worktree list lacked its filing and
// when no list came at all (#18009), so this says what it saw, not which.
const AWAITING_DESTINATION_COPY: RecoveryCopy = {
  title: "Choose where this panel runs",
  description:
    "Restore couldn't confirm this panel's worktree, so it hasn't started. Choose a worktree for it, or keep the folder it began in.",
};

const OUTCOME_MESSAGES: Partial<Record<RestoreRecoveryLaunchResult, RecoveryCopy>> = {
  "held-elsewhere": {
    title: "Conversation already open",
    description: "Another panel is using that conversation. Pick a different one.",
  },
  unavailable: {
    title: "Couldn't start this panel",
    description: "The panel changed while it was starting. Try again.",
  },
};

function FolderRow({ label, path }: { label: string; path: string }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2 text-xs">
      <dt className="shrink-0 text-text-secondary">{label}</dt>
      <TruncatedTooltip content={path}>
        <dd className="min-w-0 truncate font-mono text-text-primary">{path}</dd>
      </TruncatedTooltip>
    </div>
  );
}

// Conversations a focus already tried to resume, so a remount — a maximize, a
// worktree switch, a tab group reusing the pane — never tries again (#13509).
const autoResumeAttempts = new Set<string>();

export function __resetRestoreRecoveryAutoResumeForTests(): void {
  autoResumeAttempts.clear();
}

function isInsideControl(target: EventTarget): boolean {
  return target instanceof Element && target.closest("button, a, [role='button']") !== null;
}

export interface RestoreRecoveryGateProps {
  panelId: string;
  /** The pane is the selected one — what a pane held by the resume setting waits for. */
  isFocused?: boolean;
  /** The pane's focus handler moves keyboard focus into this surface. */
  containerRef?: Ref<HTMLDivElement>;
}

/**
 * The in-pane surface of a pane restore held instead of launching (#12434).
 *
 * Nothing here runs on its own: no picker opens and nothing takes focus on
 * mount, so a restart that holds several panes doesn't stack prompts. Every
 * way out is an explicit choice — resume the conversation restore already
 * knew, pick one from the folder it began in, or start a new one where the
 * pane now runs.
 *
 * The one exception is a pane the resume setting held (#13509) while it allows
 * resuming: once it is the selected pane, in a window that has focus and a view
 * that is on screen, it resumes the conversation it carries, once. A pane that
 * is merely visible starts nothing, nor does a project restoring behind
 * another until it is looked at, and a press on one of the buttons is that
 * button's choice. Only the setting a pane first sees arms it, so switching
 * the setting on doesn't start the pane behind the settings dialog.
 */
export function RestoreRecoveryGate({
  panelId,
  isFocused = false,
  containerRef,
}: RestoreRecoveryGateProps) {
  const { recovery, heldOnRestart, agentId, cwd, originCwd, filedWorktreeId } = usePanelStore(
    useShallow((state) => {
      const panel = state.panelsById[panelId];
      const pty = panel && isPtyPanel(panel) ? panel : undefined;
      return {
        recovery: pty?.restoreRecovery,
        heldOnRestart: pty?.holdOnRestart === true,
        agentId: pty?.launchAgentId,
        cwd: pty?.cwd ?? "",
        originCwd: pty ? resolveConversationSearchCwd(pty) : "",
        filedWorktreeId: panel?.worktreeId,
      };
    })
  );
  // The worktree the pane is filed under, once this view lists it. A pane held
  // because restore couldn't read the list is still filed where it was moved
  // (#18009), and moving it to the worktree it is already in does nothing, so
  // running it there needs a choice of its own.
  const filedWorktreePath = useWorktreeStoreOptional(
    (state) => (filedWorktreeId ? state.worktrees.get(filedWorktreeId)?.path : undefined),
    undefined
  );
  const confirmDestination = usePanelStore((state) => state.confirmRestoreRecoveryDestination);
  // Every pane in this view the same unclean end held, so they can be resumed
  // together from any one of them.
  const remoteHostName = useHostConnectionStore((state) =>
    isRemoteWindow() ? (state.hostName ?? state.hostId ?? undefined) : undefined
  );
  const hostEndHeldCount = usePanelStore(
    (state) => heldForHostEndIds(state.panelsById, state.panelIds).length
  );
  // Every held pane in this view with no process, whatever held it (#18408):
  // wider than the Resume all set, which can only take panes it can start.
  const closableHeldCount = usePanelStore(
    (state) => closableHeldIds(state.panelsById, state.panelIds).length
  );
  // The panes the confirmation names, fixed when it opens, and the auto-resume
  // attempt its opening used up that a Cancel gives back.
  const [pendingClose, setPendingClose] = useState<{
    ids: string[];
    releaseAttempt?: string;
  } | null>(null);
  const [isLaunching, setIsLaunching] = useState(false);
  const [outcome, setOutcome] = useState<RestoreRecoveryLaunchResult | null>(null);
  const bulkOutcome = useSyncExternalStore(subscribeBulkResumeOutcomes, () =>
    getBulkResumeOutcome(panelId)
  );
  // Unknown until the settings load, and unknown never resumes anything.
  const resumePolicy = useAgentSettingsStore((state) =>
    state.isInitialized ? resolveResumeOnRestart(state.settings) : undefined
  );
  // A held pane waits for an explicit choice, even one the setting held before
  // the hold was asked for (#14017, #18178).
  const resumesOnFocusId =
    recovery?.reason === "resume-deferred" &&
    !heldOnRestart &&
    !recovery.awaitingDestination &&
    resumePolicy !== undefined &&
    resumePolicy !== "never"
      ? recovery.sessionId
      : undefined;
  const attemptKey =
    resumesOnFocusId !== undefined ? `${panelId}\u0000${resumesOnFocusId}` : undefined;
  // The setting this surface first saw. A later change takes effect from the
  // next restart, not under a pane that is already selected.
  const [firstKnownPolicy, setFirstKnownPolicy] = useState(resumePolicy);
  if (firstKnownPolicy === undefined && resumePolicy !== undefined) {
    setFirstKnownPolicy(resumePolicy);
  }
  const armed = firstKnownPolicy !== undefined && firstKnownPolicy !== "never";

  useEffect(() => {
    if (!isFocused || !armed || attemptKey === undefined || resumesOnFocusId === undefined) {
      return;
    }
    const sessionId = resumesOnFocusId;
    const attempt = () => {
      if (autoResumeAttempts.has(attemptKey)) return;
      if (!isProjectViewObservable() || !document.hasFocus()) return;
      autoResumeAttempts.add(attemptKey);
      setIsLaunching(true);
      setOutcome(null);
      void launchFromRestoreRecovery(panelId, { kind: "resume", sessionId })
        .then((result) => {
          if (result !== "launched") setOutcome(result);
        })
        .finally(() => setIsLaunching(false));
    };
    attempt();
    window.addEventListener("focus", attempt);
    const unsubscribe = subscribeProjectViewObservability((observable) => {
      if (observable) attempt();
    });
    return () => {
      window.removeEventListener("focus", attempt);
      unsubscribe();
    };
  }, [isFocused, armed, attemptKey, resumesOnFocusId, panelId]);

  if (!recovery) return null;

  const agentName = (agentId && getAgentConfig(agentId)?.name) || agentId || "Agent";
  const awaitingDestination = recovery.awaitingDestination === true;
  const copy = awaitingDestination
    ? AWAITING_DESTINATION_COPY
    : armed && resumesOnFocusId !== undefined
      ? RESUMES_ON_FOCUS_COPY
      : recovery.reason === "host-ended-uncleanly" && recovery.hostEnd
        ? {
            ...REASON_COPY[recovery.reason],
            description: describeHostEnd(recovery.hostEnd, Date.now(), remoteHostName),
          }
        : REASON_COPY[recovery.reason];
  const shownOutcome = outcome ?? bulkOutcome;
  const outcomeMessage = shownOutcome ? OUTCOME_MESSAGES[shownOutcome] : undefined;

  const launch = (choice: RestoreRecoveryChoice): Promise<RestoreRecoveryLaunchResult> => {
    setIsLaunching(true);
    setOutcome(null);
    clearBulkResumeOutcome(panelId);
    return launchFromRestoreRecovery(panelId, choice)
      .then((result) => {
        if (result !== "launched") setOutcome(result);
        return result;
      })
      .finally(() => setIsLaunching(false));
  };

  // A press on a control is a choice of its own, made before the selection the
  // same press causes could start anything.
  const onPointerDownCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (attemptKey !== undefined && isInsideControl(event.target)) {
      autoResumeAttempts.add(attemptKey);
    }
  };

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onPointerDownCapture={onPointerDownCapture}
      className="flex-1 min-h-0 bg-surface-canvas flex flex-col items-center overflow-auto focus-visible:-outline-offset-2"
    >
      <div className="my-auto w-full max-w-lg space-y-4 px-6 py-8">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-[var(--radius-md)] bg-overlay-subtle border border-border-default flex items-center justify-center">
            <FolderClock className="w-4 h-4 text-text-secondary" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{copy.title}</h2>
            <p className="text-xs text-text-secondary">{agentName} hasn't started in this pane</p>
          </div>
        </div>

        <p className="text-xs text-text-secondary">{copy.description}</p>

        <dl className="space-y-1">
          <FolderRow label="Conversation folder" path={originCwd} />
          {!awaitingDestination && <FolderRow label="Runs in" path={cwd} />}
          {recovery.hostEnd && <FolderRow label="Recorded cause" path={recovery.hostEnd.cause} />}
        </dl>

        {outcomeMessage && (
          <InlineStatusBanner
            severity="warning"
            icon={FolderClock}
            title={outcomeMessage.title}
            description={outcomeMessage.description}
            role="status"
            ariaLive="polite"
          />
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {closableHeldCount > 1 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={isLaunching}
              onClick={() => {
                // A keyboard press selects the pane with no pointer-down first,
                // and that selection must not resume the pane being closed.
                const releaseAttempt =
                  attemptKey !== undefined && !autoResumeAttempts.has(attemptKey)
                    ? attemptKey
                    : undefined;
                if (releaseAttempt !== undefined) autoResumeAttempts.add(releaseAttempt);
                const { panelsById, panelIds } = usePanelStore.getState();
                setPendingClose({ ids: closableHeldIds(panelsById, panelIds), releaseAttempt });
              }}
            >
              <Trash2 aria-hidden="true" />
              {`Close all ${closableHeldCount.toLocaleString()}`}
            </Button>
          )}
          {awaitingDestination ? (
            <>
              {filedWorktreePath && !isWithinDirectory(cwd, filedWorktreePath) && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => confirmDestination(panelId, filedWorktreePath)}
                >
                  Use this worktree
                </Button>
              )}
              <Button
                size="sm"
                variant="contrast"
                onClick={() => confirmDestination(panelId, originCwd)}
              >
                Keep original folder
              </Button>
            </>
          ) : (
            <>
              {recovery.reason === "host-ended-uncleanly" &&
                recovery.sessionId !== undefined &&
                hostEndHeldCount > 1 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isLaunching}
                    onClick={() => {
                      setIsLaunching(true);
                      setOutcome(null);
                      void resumeAllHeldForHostEnd().finally(() => setIsLaunching(false));
                    }}
                  >
                    <RotateCcw aria-hidden="true" />
                    {`Resume all ${hostEndHeldCount.toLocaleString()}`}
                  </Button>
                )}
              <FindCodexSessionAction
                panelId={panelId}
                onOpenSession={(sessionId) => launch({ kind: "resume", sessionId })}
              />
              <Button
                size="sm"
                variant="ghost"
                disabled={isLaunching}
                onClick={() => void launch({ kind: "fresh" })}
              >
                <Play aria-hidden="true" />
                Start new session
              </Button>
              {recovery.sessionId !== undefined && (
                <Button
                  size="sm"
                  variant="contrast"
                  disabled={isLaunching}
                  onClick={() => {
                    const sessionId = recovery.sessionId;
                    if (sessionId !== undefined) void launch({ kind: "resume", sessionId });
                  }}
                >
                  <RotateCcw aria-hidden="true" />
                  Resume session
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      <ConfirmDialog
        isOpen={pendingClose !== null}
        onClose={() => {
          if (pendingClose?.releaseAttempt !== undefined) {
            autoResumeAttempts.delete(pendingClose.releaseAttempt);
          }
          setPendingClose(null);
        }}
        title={`Close ${pluralize(pendingClose?.ids.length ?? 0, "held panel")}?`}
        description={`None of them has started, so no agent stops. They stay in Recently closed for ${TRASH_TTL_SECONDS}\u00a0seconds, then close for good.`}
        confirmLabel="Close panels"
        variant="destructive"
        onConfirm={() => {
          const ids = pendingClose?.ids;
          setPendingClose(null);
          if (ids) closeHeldPanes(ids);
        }}
      />
    </div>
  );
}
