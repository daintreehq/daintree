import { useEffect, useId, useState, type ComponentType } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { TimeAgo } from "@/components/ui/TimeAgo";
import { getAgentConfig } from "@/config/agents";
import { useDohertyGate } from "@/hooks/useDeferredLoading";
import { logWarn } from "@/utils/logger";
import type { HelpPastSession, HelpPastSessionsListing } from "@shared/types/ipc/help";
import { isListedAssistantAgent } from "./pastSessionsNote";
import type { PausedStartNewOptions } from "./useHelpSessionLanes";

type PastSessionsVerdict = PausedStartNewOptions["pastSessions"];

interface PausedConversation {
  workspaceId: string;
  slot: number;
  agentId: string;
  /** Empty when main never recorded one, as for a lane still running on its host. */
  agentSessionId: string;
  live: boolean;
}

type Lookup = { key: string; read?: number } & (
  | { status: "found"; session: HelpPastSession }
  // The listing was read whole and this conversation isn't in it.
  | { status: "missing" }
  // The listing failed, or left out what it couldn't read or hold.
  | { status: "unknown" }
);

const lookupKey = (c: PausedConversation) =>
  `${c.workspaceId}\u0000${c.slot}\u0000${c.agentId}\u0000${c.agentSessionId}`;

/**
 * The conversation a paused lane would resume, as the agent's own store names it:
 * the same listing "Resume a past session…" reads, matched by exact id, so the
 * title shown is never another conversation's.
 */
function usePausedConversationSummary(conversation: PausedConversation): {
  lookup: Lookup | null;
  rereading: boolean;
} {
  const key = lookupKey(conversation);
  const { workspaceId, agentId, agentSessionId } = conversation;
  const listed = isListedAssistantAgent(agentId);
  const listable = agentSessionId !== "" && listed;
  const [lookup, setLookup] = useState<Lookup | null>(null);
  // Past sessions can change while the screen waits (a thread archived in the
  // agent's own app): read again whenever the window comes back to the person.
  const [readCount, setReadCount] = useState(0);
  useEffect(() => {
    if (!listable) return;
    const reread = () => {
      if (document.visibilityState === "visible") setReadCount((n) => n + 1);
    };
    const view = document.defaultView;
    view?.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    return () => {
      view?.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
    };
  }, [listable]);

  useEffect(() => {
    if (!listable) return;
    let cancelled = false;
    // Optional-chained like the panel's peek: a missing binding reads as unchecked.
    const request =
      window.electron.help.listPastSessions?.(workspaceId, { listing: true }) ??
      Promise.resolve(null);
    request.then(
      (answer) => {
        if (cancelled) return;
        if (!answer) {
          setLookup({ key, read: readCount, status: "unknown" });
          return;
        }
        // A host on an older build sends bare rows, which can't say whether they're all of them.
        const listing: HelpPastSessionsListing = Array.isArray(answer)
          ? { sessions: answer, unreadable: [], truncated: true }
          : answer;
        const session = listing.sessions.find(
          (s) => s.sessionId === agentSessionId && s.agentId === agentId
        );
        const partial =
          listing.truncated || listing.unreadable.some((unreadable) => unreadable === agentId);
        setLookup(
          session
            ? { key, read: readCount, status: "found", session }
            : { key, read: readCount, status: partial ? "unknown" : "missing" }
        );
      },
      (error: unknown) => {
        logWarn("HelpPanel: failed to look up the paused conversation", { error });
        if (!cancelled) setLookup({ key, read: readCount, status: "unknown" });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [key, listable, workspaceId, agentId, agentSessionId, readCount]);

  // A listed agent with no recorded id was never looked for, which isn't "not there".
  if (!listable) {
    return { lookup: { key, status: listed ? "unknown" : "missing" }, rereading: false };
  }
  const current = lookup && lookup.key === key ? lookup : null;
  // The last answer stays on screen while a re-read is out, but nothing acts on it.
  return { lookup: current, rereading: current !== null && current.read !== readCount };
}

interface HelpPausedConversationProps {
  conversation: PausedConversation;
  /** The Resume button's glyph: the captured agent's own mark. */
  icon: ComponentType<{ className?: string }>;
  onResume: () => void;
  /** Absent when a fresh start isn't possible here (the captured agent isn't installed). */
  onStartNew?: (options: PausedStartNewOptions) => void;
  /** What the lookup established, for the lane's other restart entry points. */
  onPastSessionsKnown?: (verdict: PastSessionsVerdict | null) => void;
}

/**
 * The paused lane's fork (#14981): which conversation this is and when it was last
 * used, then carry on with it or start a new one. Resume stays the single primary.
 */
export function HelpPausedConversation({
  conversation,
  icon: AgentIcon,
  onResume,
  onStartNew,
  onPastSessionsKnown,
}: HelpPausedConversationProps) {
  const { lookup, rereading } = usePausedConversationSummary(conversation);
  const showSkeleton = useDohertyGate(lookup === null);
  const titleId = useId();
  const metaId = useId();
  const noteId = useId();

  const agentName = getAgentConfig(conversation.agentId)?.name ?? conversation.agentId;
  const session = lookup?.status === "found" ? lookup.session : null;
  const untitled = !session || session.title === "Untitled conversation";
  const fallbackTitle = conversation.live ? "Running conversation" : "Paused conversation";
  // Only a conversation seen in the listing is promised to stay there: one the
  // listing left out (capped, unreadable, or gone) may have nowhere to come back from.
  const keptInPastSessions = !conversation.live && session !== null;
  // A store that recorded no time gives 0, which is no time at all.
  const lastActive = session && session.updatedAt > 0 ? session.updatedAt : null;
  const verdict: PastSessionsVerdict | null =
    lookup === null
      ? null
      : rereading
        ? "unchecked"
        : lookup.status === "found"
          ? "kept"
          : lookup.status === "missing"
            ? "not-found"
            : "unchecked";
  useEffect(() => {
    onPastSessionsKnown?.(verdict);
  }, [onPastSessionsKnown, verdict]);

  return (
    <div className="flex flex-col items-center gap-5 w-full max-w-[36ch]">
      {/* Two title lines and the meta line are held from the first frame, so a
          title arriving late never moves the buttons under the pointer. */}
      <div className="flex flex-col items-center justify-end gap-1 w-full min-h-[4.25rem]">
        {lookup === null ? (
          <span
            aria-hidden="true"
            className={cn(
              "block h-5 my-0.5 w-4/5 rounded-[var(--radius-sm)]",
              showSkeleton && "bg-tint/[0.08] animate-pulse-delayed"
            )}
          />
        ) : (
          <p
            id={titleId}
            className={cn(
              "text-base font-medium leading-6 line-clamp-2 break-words",
              untitled ? "text-text-secondary" : "text-text-primary"
            )}
            title={session && !untitled ? session.title : undefined}
          >
            {session && !untitled ? session.title : (session?.title ?? fallbackTitle)}
          </p>
        )}
        <p id={metaId} className="text-xs text-text-secondary">
          {agentName}
          {conversation.live ? (
            " · still running"
          ) : lastActive !== null ? (
            <>
              {" · "}
              <TimeAgo timestamp={lastActive} verbose prefix="last active " />
            </>
          ) : null}
        </p>
      </div>
      <div className="flex flex-col gap-2 w-full">
        <Button
          type="button"
          variant="contrast"
          className="w-full"
          onClick={onResume}
          aria-describedby={lookup === null ? metaId : `${titleId} ${metaId}`}
          data-testid="help-resume-assistant"
        >
          <AgentIcon />
          {conversation.live ? "Show conversation" : "Resume conversation"}
        </Button>
        {onStartNew && (
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={() => onStartNew({ pastSessions: verdict ?? "unchecked" })}
            aria-describedby={keptInPastSessions ? noteId : undefined}
            data-testid="help-restart-paused-conversation"
          >
            Start new conversation
          </Button>
        )}
        {onStartNew && (
          // The note's line is held whether or not it fills, so a lookup that ends
          // without a match never moves the buttons.
          <p id={noteId} className="min-h-4 text-2xs text-text-secondary">
            {keptInPastSessions ? "This conversation stays in past sessions" : null}
          </p>
        )}
      </div>
    </div>
  );
}
