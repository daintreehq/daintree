/**
 * Standing preferences the person told an Assistant to keep (#18415). Kept by
 * Daintree, per project and once for every project, so every later session of
 * that Assistant has them whichever agent CLI runs it. They are background
 * context the person can see, edit and remove in Settings, never authority.
 */

export type KeptPreferenceScope = "global" | "project";

export interface KeptPreference {
  id: string;
  text: string;
  /** Epoch ms of the keep or the latest edit. */
  keptAt: number;
}

export interface KeptPreferencesListing {
  global: KeptPreference[];
  /** Null when the caller shows no project. */
  project: KeptPreference[] | null;
}

export type KeptPreferenceEdit =
  | { kind: "update"; id: string; text: string }
  | { kind: "delete"; id: string };

export type KeptPreferenceEditResult =
  | { status: "ok"; listing: KeptPreferencesListing }
  | { status: "refused"; reason: "missing" | "invalid" | "full" | "error"; message: string };

/** One preference, in characters. A preference is a sentence or two, not a note. */
export const KEPT_PREFERENCE_MAX_CHARS = 500;
/** All of one scope's preferences together, in characters. */
export const KEPT_PREFERENCES_MAX_TOTAL_CHARS = 8000;
