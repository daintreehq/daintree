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
        const store = usePanelStore.getState();
        // Only a title a pane took is newer than a record read before it.
        if (store.panelsById[payload.id]) noteObservedTitleEvent(payload.id);
        store.updateLastObservedTitle(payload.id, payload.title);
      })
    )
  );
  d.add(toDisposable(resetObservedTitleEvents));
  return d;
}
