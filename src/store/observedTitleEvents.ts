/**
 * Which terminals heard an observed-title event since a mark (#18369), so a
 * host record read before that event never overwrites the label it carried.
 * Kept apart from the listener so a reader doesn't load the panel store to ask.
 */
let eventCount = 0;
const lastEventAt = new Map<string, number>();

export function noteObservedTitleEvent(terminalId: string): void {
  eventCount += 1;
  lastEventAt.set(terminalId, eventCount);
}

/** A mark to take before reading host records. */
export function observedTitleEventMark(): number {
  return eventCount;
}

/** A title for this terminal arrived after `mark`, so it is newer than a record read before it. */
export function observedTitleChangedSince(terminalId: string, mark: number): boolean {
  return (lastEventAt.get(terminalId) ?? 0) > mark;
}

export function resetObservedTitleEvents(): void {
  lastEventAt.clear();
}
