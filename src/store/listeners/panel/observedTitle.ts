import { terminalClient } from "@/clients";
import { usePanelStore } from "@/store/panelStore";
import { DisposableStore, toDisposable } from "@/utils/disposable";

/**
 * Label each pane from its agent's titles as the host observes them (#18369),
 * so a cached view, which parses none of its output, keeps them current too.
 */
export function setupObservedTitleListeners(): DisposableStore {
  const d = new DisposableStore();
  d.add(
    toDisposable(
      terminalClient.onObservedTitle((payload) => {
        usePanelStore.getState().updateLastObservedTitle(payload.id, payload.title);
      })
    )
  );
  return d;
}
