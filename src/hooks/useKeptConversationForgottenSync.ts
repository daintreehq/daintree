import { useEffect } from "react";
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
      window.electron?.help?.onKeptConversationForgotten?.(({ projectId, slot }) =>
        useHelpPanelStore.getState().clearHibernateSession(projectId, slot)
      ),
    []
  );
}
