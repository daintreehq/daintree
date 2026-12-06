import { terminalClient } from "@/clients";
import { usePanelStore } from "@/store/panelStore";
import { DisposableStore, toDisposable } from "@/utils/disposable";
import { noteObservedTitleEvent, resetObservedTitleEvents } from "@/store/observedTitleEvents";

/**
 * Label each pane from its agent's titles as the host observes them (#18369),
 * so a cached view, which parses none of its output, keeps them current too.
 */
export function setupObservedTitleListeners(): DisposableStore {
  const d = new DisposableStore();
  d.add(
    toDisposable(
      terminalClient.onObservedTitle((payload) => {
        noteObservedTitleEvent(payload.id);
        usePanelStore.getState().updateLastObservedTitle(payload.id, payload.title);
      })
    )
  );
  d.add(toDisposable(resetObservedTitleEvents));
  return d;
}
