import { isolatedComposerScope, makeDraftKey } from "@/lib/draftKey";
import type { VoiceRecordingTarget } from "@/store/voiceRecordingStore";

/**
 * Names the dictation id of the isolated composer holding the keyboard, on its
 * compact host and on the Expanded Editor it portals out to.
 */
export const DICTATION_VOICE_ID_ATTR = "data-dictation-voice-id";

/**
 * The global assistant's composer dictates under its own draft key, as a Canopy
 * reply does: with no project, so its words never reach a project's draft.
 */
export function globalAssistantVoiceId(terminalId: string): string {
  return makeDraftKey(terminalId, isolatedComposerScope());
}

export function isGlobalAssistantTarget(target: VoiceRecordingTarget | null | undefined): boolean {
  return target?.surface === "global-assistant";
}

export type GlobalAssistantDictation =
  | {
      ok: true;
      target: VoiceRecordingTarget;
      /** Puts the keyboard in the composer. */
      focus: () => void;
    }
  | { ok: false; message: string };

interface Registration {
  voiceId: string;
  resolve: () => GlobalAssistantDictation;
  /**
   * Whether it can still take words: it holds the input, isn't asking for a
   * secret, and its run hasn't ended. A stream still opening counts, so a
   * dictation goes on through a remount.
   */
  holdsInput: () => boolean;
}

// Several can be mounted while one hands over to the next; the latest is the one on screen.
const registrations: Registration[] = [];
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

/** A mounted global composer says whether it can take dictation now, and why not. */
export function registerGlobalAssistantDictation(
  voiceId: string,
  resolve: () => GlobalAssistantDictation,
  holdsInput: () => boolean
): () => void {
  const registration = { voiceId, resolve, holdsInput };
  registrations.push(registration);
  changed();
  return () => {
    const index = registrations.indexOf(registration);
    if (index >= 0) registrations.splice(index, 1);
    changed();
  };
}

/** A mounted composer's `holdsInput` answer may have changed. */
export function noteGlobalAssistantDictationChanged(): void {
  changed();
}

/** Told of every mount, unmount and change of a global composer. */
export function subscribeGlobalAssistantDictation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether a mounted global composer under `voiceId` can still take words. */
export function globalAssistantHoldsInput(voiceId: string): boolean {
  return registrations.some((r) => r.voiceId === voiceId && r.holdsInput());
}

/** The mounted global composer: the one `voiceId` names, or the latest. Null with none mounted. */
export function resolveGlobalAssistantDictation(voiceId?: string): GlobalAssistantDictation | null {
  for (let i = registrations.length - 1; i >= 0; i--) {
    const registration = registrations[i]!;
    if (voiceId === undefined || registration.voiceId === voiceId) return registration.resolve();
  }
  return null;
}

interface FocusedElement {
  closest(selector: string): { getAttribute(name: string): string | null } | null;
}

/** The global composer holding the keyboard, as the dictation key finds it; null when none does. */
export function resolveFocusedGlobalAssistantDictation(
  active: FocusedElement | null = typeof document === "undefined" ? null : document.activeElement
): GlobalAssistantDictation | null {
  const voiceId = active
    ?.closest(`[${DICTATION_VOICE_ID_ATTR}]`)
    ?.getAttribute(DICTATION_VOICE_ID_ATTR);
  return voiceId ? resolveGlobalAssistantDictation(voiceId) : null;
}

export const NO_GLOBAL_ASSISTANT: Extract<GlobalAssistantDictation, { ok: false }> = {
  ok: false,
  message: "Start the global assistant before dictating into it.",
};
