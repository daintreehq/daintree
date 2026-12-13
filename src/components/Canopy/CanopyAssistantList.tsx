import { useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { LOCAL_HOST_ID } from "@shared/types/remoteHosts";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/Callout";
import { PilotRunState } from "@/components/Pilot/PilotRunState";
import { TerminalIcon } from "@/components/Terminal/TerminalIcon";
import { formatWaitAge } from "@/lib/projectRowStatus";
import { deriveTerminalChrome } from "@/utils/terminalChrome";
import { assistantTerminalApi } from "@/services/assistantSubject";
import { assistantBand, canopyAssistantDomId } from "./openAssistantItem";
import { CanopyTerminal } from "./CanopyTerminal";
import { CanopyRowAge, CanopyWhereLine, MetaDot, OVERDUE_WAIT_MS } from "./CanopyRow";
import {
  assistantAgePhrase,
  assistantDisplayName,
  assistantRowNote,
  assistantStateSince,
  assistantStatus,
  assistantSupervision,
  type CanopyAssistantItem,
} from "./canopyAssistants";

/**
 * One Daintree Assistant in the list, in a worker row's own shape: the same
 * lead column with the agent it runs on, its role and session as the name
 * with the clock beside it, one line of what it is doing, and where it runs
 * on the bottom line. Supervision gets the status line's one note; the rest
 * is in its description and its pane. No archive, trash or rename: those are
 * a worker's.
 */
export function CanopyAssistantRow({
  item,
  isSelected,
  tabbable,
  nowMs,
  onSelect,
  onOpen,
  onKeyDown,
}: {
  item: CanopyAssistantItem;
  isSelected: boolean;
  tabbable: boolean;
  /** The panel's clock, for how long it has been in its state. */
  nowMs: number;
  onSelect: () => void;
  onOpen: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const domId = canopyAssistantDomId(item.id);
  const status = assistantStatus(item);
  const note = assistantRowNote(item);
  const chrome = deriveTerminalChrome({ launchAgentId: item.agentId ?? undefined });
  const sinceMs = assistantStateSince(item);
  const age = sinceMs === null ? null : formatWaitAge(sinceMs, nowMs);
  // An ask left unanswered for minutes, as a worker's: a handback is news,
  // not something it waits on.
  const overdue =
    item.ask !== null &&
    item.ask !== "handback" &&
    sinceMs !== null &&
    nowMs - sinceMs >= OVERDUE_WAIT_MS;
  // A place, as a worker's bottom line says one; the global assistant has
  // no project, so its scope stands there instead.
  const place = item.projectName ?? "Global";
  // Its role and session say which assistant this is, as a worker's task
  // names it; the agent it runs on follows, as a worker's does.
  const name = [assistantDisplayName(item), item.session, item.agentName]
    .filter((part): part is string => !!part)
    .join(", ");
  const meta = [
    status,
    age === null ? null : assistantAgePhrase(item, age),
    overdue ? "waiting a while" : null,
    [place, item.hostName].filter(Boolean).join(" · "),
    item.label,
    ...assistantSupervision(item),
  ]
    .filter((part): part is string => !!part)
    .join(", ");
  return (
    <div
      id={domId}
      role="option"
      aria-selected={isSelected}
      aria-label={name}
      aria-describedby={`${domId}-meta`}
      tabIndex={tabbable ? 0 : -1}
      data-canopy-assistant=""
      data-ask={item.ask ?? undefined}
      onFocus={() => {
        if (!isSelected) onSelect();
      }}
      onClick={onSelect}
      onDoubleClick={onOpen}
      onKeyDown={onKeyDown}
      className="canopy-inbox-row group/row relative flex w-full shrink-0 cursor-pointer items-stretch gap-3 px-3 py-2.5 text-left"
    >
      <span id={`${domId}-meta`} className="sr-only">
        {meta}
      </span>
      <span aria-hidden="true" data-canopy-lead="" className="flex w-10 shrink-0 flex-col">
        <span className="flex h-5 items-center gap-2">
          <span className="flex size-4 items-center justify-center">
            <PilotRunState band={assistantBand(item)} agentState={item.agentState ?? undefined} />
          </span>
          <span className="flex size-4 items-center justify-center">
            <TerminalIcon chrome={chrome} className="h-4 w-4" brandColor={chrome.color} />
          </span>
        </span>
      </span>
      <span aria-hidden="true" className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-3">
          <span
            data-canopy-assistant-name=""
            className="flex min-w-0 flex-1 text-sm leading-5 text-text-primary"
          >
            {/* The role gives way first: the session is what tells two apart. */}
            <span className="min-w-0 truncate">{assistantDisplayName(item)}</span>
            {item.session !== null && (
              <span className="flex shrink-0 whitespace-nowrap">
                <MetaDot />
                {item.session}
              </span>
            )}
          </span>
          {age !== null && <CanopyRowAge age={age} overdue={overdue} />}
        </span>
        <span className="flex h-4 min-w-0 items-center gap-1.5 text-xs leading-4">
          <span
            className={cn(
              "min-w-0 truncate",
              // An ask stays in full ink; an assistant at its prompt steps down.
              item.ask ? "text-text-primary" : "text-text-secondary"
            )}
          >
            {status}
          </span>
          {note !== null && (
            <span
              data-canopy-assistant-note=""
              className="ml-auto flex max-w-[55%] min-w-0 shrink-0 items-center pl-1.5 text-text-secondary"
            >
              <span className="min-w-0 truncate">{note}</span>
            </span>
          )}
        </span>
        <CanopyWhereLine
          emoji={item.projectEmoji}
          project={place}
          worktree={null}
          host={item.hostName}
        />
      </span>
    </div>
  );
}

/**
 * The selected assistant's own live session, through the exact-subject viewer,
 * and the way into its lane. Nothing it shows is read by Canopy's readers.
 */
export function CanopyAssistantPane(props: CanopyAssistantPaneHeadProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="canopy-assistant-pane">
      <CanopyAssistantPaneHead {...props} />
      <CanopyAssistantPaneFrame>
        <AssistantLiveTerminal item={props.item} />
      </CanopyAssistantPaneFrame>
    </div>
  );
}

interface CanopyAssistantPaneHeadProps {
  item: CanopyAssistantItem;
  /** Why the last "Open in Assistant" didn't, in words. */
  refusal: string | null;
  onOpen: () => void;
  /** The inbox is narrowed to the workers it started or was handed. */
  showingWork: boolean;
  /** Narrow the inbox to its work, or, while it is, show the whole inbox again. */
  onShowWork: () => void;
}

/**
 * What the pane says above an assistant's session: what it is doing, where
 * it runs, how it supervises, and what waits on the person.
 */
export function CanopyAssistantPaneHead({
  item,
  refusal,
  onOpen,
  showingWork,
  onShowWork,
}: CanopyAssistantPaneHeadProps) {
  const supervision = assistantSupervision(item);
  const status = assistantStatus(item);
  return (
    <>
      {/* Wraps rather than clips where the pane is narrow, as it is docked beside an agent. */}
      <div className="flex min-h-9 min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-1 py-1 text-xs select-none">
        {/* What it is doing, as its row says it: the observation, never a verdict. */}
        <span
          data-canopy-assistant-state=""
          className={cn(
            "flex max-w-full min-w-0 shrink-0 items-center gap-1.5",
            item.ask ? "text-text-primary" : "text-text-secondary"
          )}
        >
          <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
            <PilotRunState band={assistantBand(item)} agentState={item.agentState ?? undefined} />
          </span>
          <span className="min-w-0 truncate">{status}</span>
        </span>
        <span className="min-w-0 shrink-0 font-medium text-text-primary">
          {assistantDisplayName(item)}
        </span>
        <span className="min-w-0 flex-1 basis-24 truncate text-text-secondary">
          {[item.scopeLabel, item.agentName].filter(Boolean).join(" · ")}
        </span>
        <Button variant="outline" size="xs" pressed={showingWork} onClick={onShowWork}>
          Show its work
        </Button>
        <Button variant="outline" size="xs" onClick={onOpen}>
          Open in Assistant
        </Button>
      </div>
      {/* In full: the row has room for one of these. */}
      {supervision.length > 0 && (
        <p
          data-canopy-assistant-supervision=""
          className="shrink-0 px-1 pb-2 text-xs leading-4 text-text-secondary"
        >
          {supervision.join(" · ")}
        </p>
      )}
      {item.ask === "confirm" && item.confirmation && (
        <div className="shrink-0 pb-2" data-canopy-assistant-confirmation="">
          <Callout severity="warning" size="compact" title="Waiting on your confirmation">
            {confirmationRoute(item)}
          </Callout>
        </div>
      )}
      {refusal !== null && (
        <div className="shrink-0 pb-2">
          <Callout severity="warning" size="compact" title="Couldn't open this assistant">
            {refusal}
          </Callout>
        </div>
      )}
    </>
  );
}

/** The frame an assistant's session sits in. */
export function CanopyAssistantPaneFrame({
  children,
  ...panel
}: {
  children: ReactNode;
  /** A pane whose sessions are tabbed above it names itself as their panel. */
  id?: string;
  role?: "tabpanel";
  "aria-labelledby"?: string;
}) {
  return (
    <div
      {...panel}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-md)] border border-border-default bg-surface-panel"
    >
      {children}
    </div>
  );
}

/** An assistant's session through the exact-subject viewer, read and typed to as its own host allows. */
function AssistantLiveTerminal({ item }: { item: CanopyAssistantItem }) {
  // Made once per pane: the pane is keyed by the exact subject, and a fresh
  // directory read hands over an equal subject that must not reopen the stream.
  const [api] = useState(() => assistantTerminalApi(item.subject));
  // The viewer is admitted by the exact subject, not by a spawn stamp: the
  // incarnation only says which run this pane is for.
  return (
    <CanopyTerminal
      runId={item.subject.terminalId}
      spawnedAt={item.subject.incarnation}
      api={api}
    />
  );
}

/**
 * Where the confirmation is answered: in the dialog its session raised, and
 * nowhere else. Canopy only says where that is; it can't answer one.
 */
function confirmationRoute(item: CanopyAssistantItem): string {
  const action = item.confirmation?.actionId ?? "an action";
  if (item.subject.hostId === LOCAL_HOST_ID && item.subject.scope.kind === "project") {
    return item.attached
      ? `Its call to ${action} waits on a dialog in its project's window. Open in Assistant to answer it there.`
      : `Its call to ${action} waits on a dialog, but no window here shows this assistant. Unanswered, the call fails when it times out.`;
  }
  return `Its call to ${action} waits on a dialog in the Daintree window this assistant runs through. Answer it there; it can't be answered from Canopy.`;
}
