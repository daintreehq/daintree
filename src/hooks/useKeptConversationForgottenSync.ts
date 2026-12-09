import { useEffect } from "react";
import { assistantSlotKey } from "@shared/config/assistantSlots";
import { useHelpPanelStore } from "@/store/helpPanelStore";

/**
 * A kept assistant conversation let go of anywhere (#18358) leaves this view's
 * mirror too. Mounted with the layout, not the lazily loaded assistant panel:
 * the mirror is one store every view persists into, so a view that never opened
 * the panel could otherwise write the forgotten entry back.
 */
export function useKeptConversationForgottenSync(): void {
  useEffect(
    () =>
      window.electron?.help?.onKeptConversationForgotten?.(
        ({ projectId, slot, agentId, agentSessionId }) => {
          // Only the conversation let go of: a view thawing late may by then
          // mirror a newer one in the same session, which stays. An id only one
          // side ever learned still names the same conversation.
          const store = useHelpPanelStore.getState();
          const mirror = store.hibernateSessions[assistantSlotKey(projectId, slot)];
          const sameConversation =
            mirror?.sessionId === agentSessionId ||
            mirror?.sessionId === "" ||
            agentSessionId === "";
          if (mirror?.agentId === agentId && sameConversation) {
            store.clearHibernateSession(projectId, slot);
          }
        }
      ),
    []
  );
}
