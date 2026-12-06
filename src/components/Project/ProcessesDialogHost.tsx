import { Suspense, lazy, useEffect } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useKeepMounted } from "@/hooks/useKeepMounted";
import { subscribeProjectViewLifecycle } from "@/lib/viewCacheState";
import { useProcessesDialogStore } from "@/store/processesDialogStore";

const LazyProcessesDialog = lazy(() =>
  import("./ProcessesDialog").then((m) => ({ default: m.ProcessesDialog }))
);

/**
 * The view's Running processes dialog (#18382), mounted by the view rather
 * than by the footer readout: the palette opens it too, and an open dialog,
 * maybe mid-kill, must not go when the readout does. Nothing loads until it
 * is first opened.
 */
export function ProcessesDialogHost() {
  const isOpen = useProcessesDialogStore((state) => state.isOpen);
  const restoreFocusTo = useProcessesDialogStore((state) => state.restoreFocusTo);
  const close = useProcessesDialogStore((state) => state.close);
  const shouldMount = useKeepMounted(isOpen);

  useEffect(() => {
    const store = useProcessesDialogStore.getState();
    store.setHostMounted(true);
    // The dialog polls while open; a cached view is one nobody can see.
    const offLifecycle = subscribeProjectViewLifecycle((phase) => {
      if (phase === "cached") useProcessesDialogStore.getState().close();
    });
    return () => {
      offLifecycle();
      useProcessesDialogStore.getState().setHostMounted(false);
    };
  }, []);

  return (
    <ErrorBoundary variant="component" componentName="ProcessesDialog" resetKeys={[Number(isOpen)]}>
      {shouldMount && (
        <Suspense fallback={null}>
          <LazyProcessesDialog
            isOpen={isOpen}
            onClose={close}
            restoreFocusTo={restoreFocusTo ?? undefined}
          />
        </Suspense>
      )}
    </ErrorBoundary>
  );
}
