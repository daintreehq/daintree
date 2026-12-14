import { create } from "zustand";
import type { CanopyTrashReviewRequest } from "@shared/types/ipc/canopy";
import { safeFireAndForget } from "@/utils/safeFireAndForget";

interface CanopyTrashReviewState {
  /** The review the global Assistant handed over, until the person closes it (#18494). */
  request: CanopyTrashReviewRequest | null;
  offer: (request: CanopyTrashReviewRequest) => void;
  /** The person closed its review: only that one goes, never a newer one. */
  settle: (id: number) => void;
}

export const useCanopyTrashReviewStore = create<CanopyTrashReviewState>((set) => ({
  request: null,
  // A newer set replaces the one held: it is the one the Assistant means, and
  // opens once the person closes any review already open.
  offer: (request) =>
    set((state) =>
      state.request !== null && state.request.id >= request.id ? state : { request }
    ),
  settle: (id) => set((state) => (state.request?.id === id ? { request: null } : state)),
}));

/**
 * The Canopy window takes the reviews main holds for it (#18494): once on
 * load, and again each time main says one is waiting. Listening starts before
 * the first take, so one offered in between is never missed. A take main has
 * answered is kept even after a stop: main has let go of it, and the store
 * outlives a remount.
 */
export function startCanopyTrashReviewListener(): () => void {
  const api = window.electron?.canopyWindow;
  if (!api?.takeTrashReview || !api.onTrashReviewOffered) return () => {};
  const take = () =>
    safeFireAndForget(
      api.takeTrashReview().then((request) => {
        if (request) useCanopyTrashReviewStore.getState().offer(request);
      }),
      { context: "Taking the Assistant's Trash review" }
    );
  const unsubscribe = api.onTrashReviewOffered(take);
  take();
  return unsubscribe;
}
