import { create } from "zustand";
import type { CanopyTrashReviewRequest } from "@shared/types/ipc/canopy";
import type { BulkTrashDrop } from "@/components/Canopy/canopyBulkTrash";
import { safeFireAndForget } from "@/utils/safeFireAndForget";

/**
 * A hand-over as the panel holds it: when the person first saw it, and the
 * runs its review left out, so a review opened again starts from both.
 */
export type HeldCanopyTrashReview = CanopyTrashReviewRequest & {
  openedAt?: number;
  held?: ReadonlyMap<string, BulkTrashDrop>;
};

interface CanopyTrashReviewState {
  /** The review the global Assistant handed over, until the person closes it (#18494). */
  request: HeldCanopyTrashReview | null;
  offer: (request: CanopyTrashReviewRequest) => void;
  /** The panel showed it: the first time only, so a review opened again keeps it. */
  noteOpened: (id: number, at: number) => void;
  /** What its review has left out so far, by where each run is, only ever growing. */
  noteHeld: (id: number, held: ReadonlyMap<string, BulkTrashDrop>) => void;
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
  noteOpened: (id, at) =>
    set((state) =>
      state.request?.id === id && state.request.openedAt === undefined
        ? { request: { ...state.request, openedAt: at } }
        : state
    ),
  noteHeld: (id, held) =>
    set((state) =>
      state.request?.id === id
        ? { request: { ...state.request, held: new Map([...(state.request.held ?? []), ...held]) } }
        : state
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
