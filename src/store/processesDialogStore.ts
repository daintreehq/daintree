import { create } from "zustand";
import type { RestoreFocusTarget } from "@/components/ui/AppDialog";
import { isProjectViewCached } from "@/lib/viewCacheState";

interface ProcessesDialogState {
  isOpen: boolean;
  /** Where the close returns when the dialog's own opener is gone; the footer readout passes itself. */
  restoreFocusTo: RestoreFocusTarget | null;
  /** Whether a host is mounted to show the dialog; an open with none would land unseen later. */
  hostMounted: boolean;
  /**
   * Opens the dialog for the machine this view shows. False when it can't be
   * shown: no host yet, or the view is cached. Opening while open keeps the
   * opening that's up, focus target included.
   */
  open: (options?: { restoreFocusTo?: RestoreFocusTarget }) => boolean;
  close: () => void;
  setHostMounted: (mounted: boolean) => void;
}

/**
 * The Running processes dialog, one per view (#18382): opened by the footer
 * readout's popover row, the closed-terminal notice, and the palette action,
 * and shown by `ProcessesDialogHost` so it doesn't depend on the readout.
 */
export const useProcessesDialogStore = create<ProcessesDialogState>()((set, get) => ({
  isOpen: false,
  restoreFocusTo: null,
  hostMounted: false,
  open: (options) => {
    const state = get();
    if (!state.hostMounted || isProjectViewCached()) return false;
    if (state.isOpen) return true;
    set({ isOpen: true, restoreFocusTo: options?.restoreFocusTo ?? null });
    return true;
  },
  close: () => set({ isOpen: false }),
  setHostMounted: (mounted) =>
    set(mounted ? { hostMounted: true } : { hostMounted: false, isOpen: false }),
}));
