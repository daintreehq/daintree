import type { GlobalAssistantSlot } from "@shared/config/globalAssistantSessions";
import { notify } from "@/lib/notify";
import { isClientAppError } from "@/utils/clientAppError";

/**
 * The person's own handover, offered when the coordinating session stopped at
 * a usage limit (#18510), between the runs the offer names only: main refuses
 * once another session coordinates or either run changed, and the person hears
 * why.
 */
export async function handGlobalCoordinationAsOffered(offer: {
  from: GlobalAssistantSlot;
  to: GlobalAssistantSlot;
  fromSession: string;
  toSession: string;
}): Promise<void> {
  try {
    await window.electron.help.setGlobalAssistantCoordinator(offer.to, offer.from, {
      from: offer.fromSession,
      to: offer.toSession,
    });
  } catch (err) {
    notify({
      type: "info",
      title: "Coordination not handed over",
      message:
        (isClientAppError(err) ? err.userMessage : undefined) ??
        "Daintree couldn't hand coordination over. Try again from the assistant panel.",
      context: { eventKind: "uiFeedback" },
    });
  }
}
