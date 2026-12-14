import { create } from "zustand";
import type { CanopyTrashReviewRequest } from "@shared/types/ipc/canopy";
import { safeFireAndForget } from "@/utils/safeFireAndForget";

interface CanopyTrashReviewState {
  /** The review the global Assistant handed over that the panel hasn't opened yet (#18494). */
  request: CanopyTrashReviewRequest | null;
  offer: (request: CanopyTrashReviewRequest) => void;
  /** The panel opened it, or set it aside: only that one goes, never a newer one. */
  settle: (id: number) => void;
}

export const useCanopyTrashReviewStore = create<CanopyTrashReviewState>((set) => ({
  request: null,
  // A newer set replaces one not opened yet: it is the one the Assistant means.
  offer: (request) =>
    set((state) =>
      state.request !== null && state.request.id >= request.id ? state : { request }
    ),
  settle: (id) => set((state) => (state.request?.id === id ? { request: null } : state)),
}));

/**
 * The Canopy window takes the reviews main holds for it (#18494): once on
 * load, and again each time main says one is waiting. Listening starts before
 * the first take, so one offered in between is never missed.
 */
export function startCanopyTrashReviewListener(): () => void {
  const api = window.electron?.canopyWindow;
  if (!api?.takeTrashReview || !api.onTrashReviewOffered) return () => {};
  let stopped = false;
  const take = () =>
    safeFireAndForget(
      api.takeTrashReview().then((request) => {
        if (!stopped && request) useCanopyTrashReviewStore.getState().offer(request);
      }),
      { context: "Taking the Assistant's Trash review" }
    );
  const unsubscribe = api.onTrashReviewOffered(take);
  take();
  return () => {
    stopped = true;
    unsubscribe();
  };
}
