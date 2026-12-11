import { useEffect, useState } from "react";
import type { InferenceEndpointsSnapshot } from "@shared/types/ipc/inferenceEndpoints";
import { formatErrorMessage } from "@shared/utils/errorMessage";

export interface InferenceEndpointsState {
  /** Null until the host's first answer. */
  snapshot: InferenceEndpointsSnapshot | null;
  error: string | null;
  retry: () => void;
}

/**
 * This host's inference endpoints (#18446), kept current by its change
 * broadcast and by agent settings changes, so an edit in another view shows
 * here too. A reply that lands after a newer one, or after unmount, is dropped.
 */
export function useInferenceEndpoints(): InferenceEndpointsState {
  const [snapshot, setSnapshot] = useState<InferenceEndpointsSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    // Each answer takes a number when it's asked for; an older one landing
    // after a newer is dropped.
    let asked = 0;
    let shown = 0;
    const api = window.electron.inferenceEndpoints;
    const apply = (ticket: number, next: InferenceEndpointsSnapshot) => {
      if (!live || ticket < shown) return;
      shown = ticket;
      setSnapshot(next);
      setError(null);
    };
    const load = () => {
      const ticket = ++asked;
      api.list().then(
        (next) => apply(ticket, next),
        (err: unknown) => {
          if (live && ticket >= shown) {
            setError(formatErrorMessage(err, "Couldn't load inference endpoints"));
          }
        }
      );
    };
    const unsubscribe = api.onChanged((next) => apply(++asked, next));
    // A linked preset renamed or deleted in the preset editor changes the
    // list's names, through agent settings rather than an endpoint change.
    const unsubscribeAgents = window.electron.agentSettings.onChanged(() => load());
    load();
    return () => {
      live = false;
      unsubscribe();
      unsubscribeAgents();
    };
  }, [attempt]);

  return { snapshot, error, retry: () => setAttempt((n) => n + 1) };
}
