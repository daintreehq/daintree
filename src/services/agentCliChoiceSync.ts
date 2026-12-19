import { cliAvailabilityClient } from "@/clients";
import { useCliAvailabilityStore } from "@/store/cliAvailabilityStore";
import { onHostResync } from "@/store/hostResyncSignal";

/**
 * Keeps this view's CLI checks current with the host's, whichever view or window
 * caused the change. Launches start the path this view's store holds, so without
 * this a view would go on starting the copy that launched before a choice
 * (#16399), and a view nobody focuses would go on reporting what it read before
 * a CLI was installed (#18466). A remote view whose link dropped may have missed
 * a change, so it reads again once the link is back.
 */
export function initAgentCliChoiceSync(): () => void {
  if (typeof window === "undefined") return () => {};
  const offs = [hearPublishedChecks(), hearCopyChoices()];
  return () => {
    for (const off of offs) off();
  };
}

function hearPublishedChecks(): () => void {
  if (!window.electron?.cliAvailability?.onChanged) return () => {};
  return cliAvailabilityClient.onChanged((snapshot) => {
    useCliAvailabilityStore.getState().applyHostSnapshot(snapshot);
  });
}

function hearCopyChoices(): () => void {
  if (!window.electron?.agentCliCopies?.onChanged) return () => {};
  const sync = () => {
    void useCliAvailabilityStore.getState().syncFromHost();
  };
  const offChange = cliAvailabilityClient.onCopiesChanged(sync);
  const offResync = onHostResync(sync);
  return () => {
    offChange();
    offResync();
  };
}
