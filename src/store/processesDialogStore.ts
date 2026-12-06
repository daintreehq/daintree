import { create } from "zustand";
import type { RestoreFocusTarget } from "@/components/ui/AppDialog";
import { isProjectViewCached } from "@/lib/viewCacheState";

interface ProcessesDialogState {
  isOpen: boolean;
  /**
   * Where the close returns once whatever opened the dialog is gone: the
   * footer readout, set by the badge for every opening. A popover row or a
   * palette opened from inside that popover goes with it.
   */
  fallbackFocus: RestoreFocusTarget | null;
  /** Whether a host is mounted to show the dialog; an open with none would land unseen later. */
  hostMounted: boolean;
  /**
   * Opens the dialog for the machine this view shows. False when it can't be
   * shown: no host yet, or the view is cached.
   */
  open: () => boolean;
  close: () => void;
  setFallbackFocus: (target: RestoreFocusTarget | null) => void;
  setHostMounted: (mounted: boolean) => void;
}

/**
 * The Running processes dialog, one per view (#18382): opened by the footer
 * readout's popover row, the closed-terminal notice, and the palette action,
 * and shown by `ProcessesDialogHost` so it doesn't depend on the readout.
 */
export const useProcessesDialogStore = create<ProcessesDialogState>()((set, get) => ({
  isOpen: false,
  fallbackFocus: null,
  hostMounted: false,
  open: () => {
    if (!get().hostMounted || isProjectViewCached()) return false;
    set({ isOpen: true });
    return true;
  },
  close: () => set({ isOpen: false }),
  setFallbackFocus: (target) => set({ fallbackFocus: target }),
  setHostMounted: (mounted) =>
    set(mounted ? { hostMounted: true } : { hostMounted: false, isOpen: false }),
}));
