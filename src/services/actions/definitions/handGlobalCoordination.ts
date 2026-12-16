import type { GlobalAssistantSlot } from "@shared/config/globalAssistantSessions";
import { notify } from "@/lib/notify";
import { isClientAppError } from "@/utils/clientAppError";

/**
 * The person's own handover, offered when the coordinating session stopped at
 * a usage limit (#18510), from the session the offer names only: main refuses
 * once another one coordinates, and the person hears why.
 */
export async function handGlobalCoordinationAsOffered(offer: {
  from: GlobalAssistantSlot;
  to: GlobalAssistantSlot;
}): Promise<void> {
  try {
    await window.electron.help.setGlobalAssistantCoordinator(offer.to, offer.from);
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
