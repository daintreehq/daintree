/**
 * Composer sends still on their way: begun, not yet accepted or refused. A
 * send clears its draft only once it settles, so a view cached meanwhile has
 * to stay alive until then for that clear to reach main, or the next cold load
 * of the project brings the sent prompt back as a draft (#18161).
 */
let inFlight = 0;
const settledListeners = new Set<() => void>();

/** Marks a send as begun; the returned call marks it settled, once. */
export function beginComposerSend(): () => void {
  inFlight += 1;
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    inFlight -= 1;
    if (inFlight > 0) return;
    for (const listener of [...settledListeners]) listener();
  };
}

export function composerSendsInFlight(): boolean {
  return inFlight > 0;
}

/** Told each time the last send on its way settles. Returns the unsubscribe. */
export function subscribeComposerSendsSettled(listener: () => void): () => void {
  settledListeners.add(listener);
  return () => {
    settledListeners.delete(listener);
  };
}

export function _resetComposerSendsForTesting(): void {
  inFlight = 0;
  settledListeners.clear();
}
