import { useCallback, useEffect, useState } from "react";
import { AppDialog } from "@/components/ui/AppDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { getAgentConfig } from "@/config/agents";
import { notify } from "@/lib/notify";
import {
  closeKeptConversations,
  useKeptConversationsDialogStore,
} from "@/store/keptConversationsDialogStore";
import { useHelpPanelStore } from "@/store/helpPanelStore";
import { logWarn } from "@/utils/logger";
import { isDrivenElsewhereRefusal, notifyHelpControlHeld } from "@/controllers/helpDriveLease";
import { readKeptConversations, type KeptConversation } from "./keptLanes";
import { isListedAssistantAgent } from "./pastSessionsNote";
import { sessionSlotLabel } from "./sessionTabTitle";

function agentName(agentId: string): string {
  return getAgentConfig(agentId)?.name ?? agentId;
}

function savedAtLabel(capturedAt: number): string {
  return new Date(capturedAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** What the row says about the conversation, as observed. */
function rowDetail(row: KeptConversation): string {
  const parts = [agentName(row.agentId)];
  parts.push(
    row.source === "mirror"
      ? "kept in this window only"
      : `last saved ${savedAtLabel(row.capturedAt)}`
  );
  if (row.agentSessionId === "") parts.push("no conversation id recorded");
  if (row.source === "main" && row.busy) parts.push("being resumed or saved");
  return parts.join(" · ");
}

/** What goes, and what stays, for the confirm's body. */
function discardConsequence(row: KeptConversation): string {
  const agent = agentName(row.agentId);
  const stays = isListedAssistantAgent(row.agentId)
    ? `${agent} keeps its own transcript, which Resume a past session… can still open.`
    : `${agent} keeps its own transcript.`;
  return `Daintree stops keeping this ${agent} conversation for ${sessionSlotLabel(row.slot)}, and the session is free for a new one. ${stays}`;
}

const REFUSED_MESSAGES = {
  none: "That session no longer keeps a conversation.",
  running: "An assistant runs in that session now, so its conversation was kept.",
  busy: "That conversation is being resumed or saved. Try again once it settles.",
  changed: "That session keeps a different conversation now, so nothing was discarded.",
} as const;

/**
 * The project's stopped assistant sessions that keep a conversation but have no
 * tab here (#18358), each of which a new session can't take while it does.
 * Reached from the capacity warning; each is discarded only after a confirm
 * that names it, and only while main still keeps that same conversation.
 */
export function KeptConversationsDialog() {
  const projectId = useKeptConversationsDialogStore((state) => state.projectId);
  const [rows, setRows] = useState<KeptConversation[] | null>(null);
  const [pending, setPending] = useState<KeptConversation | null>(null);
  const [discarding, setDiscarding] = useState(false);

  const refresh = useCallback(async (forProject: string) => {
    try {
      const read = await readKeptConversations(forProject);
      if (useKeptConversationsDialogStore.getState().projectId === forProject) setRows(read);
    } catch (err) {
      logWarn("[HelpPanel] Reading kept conversations failed", { error: err });
      if (useKeptConversationsDialogStore.getState().projectId === forProject) setRows([]);
    }
  }, []);

  useEffect(() => {
    setRows(null);
    setPending(null);
    if (projectId !== null) void refresh(projectId);
  }, [projectId, refresh]);

  const discard = async (row: KeptConversation) => {
    if (projectId === null) return;
    setDiscarding(true);
    try {
      if (row.source === "main") {
        const outcome = await window.electron.help.forgetKeptConversation(projectId, row.slot, {
          agentId: row.agentId,
          agentSessionId: row.agentSessionId,
          capturedAt: row.capturedAt,
          revision: row.revision,
        });
        if (outcome.status === "refused") {
          notify({
            type: "warning",
            title: "Conversation kept",
            message: REFUSED_MESSAGES[outcome.reason],
            context: { eventKind: "uiFeedback" },
          });
          return;
        }
        useHelpPanelStore.getState().clearHibernateSession(projectId, row.slot);
      } else {
        // Only a mirror main has nothing for, in a session with no tab, is this view's to drop.
        const still = await readKeptConversations(projectId);
        if (still.some((other) => other.slot === row.slot && other.source === "mirror")) {
          useHelpPanelStore.getState().clearHibernateSession(projectId, row.slot);
        }
      }
    } catch (err) {
      // Another device has control: say who, and offer it, not "try again" (#18396).
      if (isDrivenElsewhereRefusal(err)) {
        notifyHelpControlHeld(projectId, "Conversation kept", err);
        return;
      }
      logWarn("[HelpPanel] Discarding a kept conversation failed", { error: err });
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      notify({
        type: "error",
        title: "Couldn't discard conversation",
        message: "The session still keeps it. Try again.",
        context: { eventKind: "uiFeedback" },
      });
    } finally {
      setDiscarding(false);
      setPending(null);
      void refresh(projectId);
    }
  };

  const isOpen = projectId !== null;

  return (
    <>
      <AppDialog
        isOpen={isOpen}
        onClose={closeKeptConversations}
        size="md"
        hasPreview
        initialFocus="cancel"
        data-testid="kept-conversations-dialog"
      >
        <AppDialog.Header>
          <AppDialog.Title>Kept assistant conversations</AppDialog.Title>
          <AppDialog.CloseButton />
        </AppDialog.Header>
        <AppDialog.Body className="space-y-3">
          <AppDialog.Description>
            These sessions have no tab, but each keeps a stopped conversation, so a new session
            can't start in its place. Discard one to free its session.
          </AppDialog.Description>
          {rows === null ? null : rows.length === 0 ? (
            <p className="text-sm text-text-secondary" data-testid="kept-conversations-empty">
              No session here keeps a conversation without a tab.
            </p>
          ) : (
            <ul className="divide-y divide-divider" data-testid="kept-conversations-list">
              {rows.map((row) => (
                <li
                  key={row.slot}
                  className="flex items-center justify-between gap-3 py-2"
                  data-testid="kept-conversation-row"
                  data-slot={row.slot}
                >
                  <div className="min-w-0">
                    <div className="text-sm text-text-primary">{sessionSlotLabel(row.slot)}</div>
                    <div className="truncate text-xs text-text-secondary">{rowDetail(row)}</div>
                  </div>
                  <Button
                    variant="ghost-danger"
                    size="sm"
                    onClick={() => setPending(row)}
                    data-testid="kept-conversation-discard"
                  >
                    Discard conversation
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </AppDialog.Body>
        <AppDialog.Footer secondaryAction={{ label: "Close", onClick: closeKeptConversations }} />
      </AppDialog>
      <ConfirmDialog
        isOpen={isOpen && pending !== null}
        onClose={() => {
          if (!discarding) setPending(null);
        }}
        zIndex="nested"
        title={pending ? `Discard ${sessionSlotLabel(pending.slot)}'s kept conversation?` : ""}
        description={pending ? discardConsequence(pending) : undefined}
        confirmLabel="Discard kept conversation"
        cancelLabel="Keep it"
        variant="destructive"
        initialFocus="cancel"
        isConfirmLoading={discarding}
        onConfirm={() => {
          if (pending) void discard(pending);
        }}
      />
    </>
  );
}
