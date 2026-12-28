import { isSilenceableEventKind, type SilenceableEventKind } from "@/lib/notify";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";

/**
 * The kind a notification's menu can offer to silence, or null. Memory notices
 * already silenced offer nothing: the critical toast still shows then, and
 * rows filed before stay until the episode ends (#18584).
 */
export function useSilenceableEventKind(kind: string | undefined): SilenceableEventKind | null {
  const memorySilenced = useNotificationSettingsStore((s) => !s.systemMemoryEnabled);
  if (!isSilenceableEventKind(kind)) return null;
  return kind === "systemMemory" && memorySilenced ? null : kind;
}
