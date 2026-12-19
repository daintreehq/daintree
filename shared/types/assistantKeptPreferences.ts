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

/** `keptAt` is the stamp the view showed: an entry changed since then is refused. */
export type KeptPreferenceEdit =
  | { kind: "update"; id: string; keptAt: number; text: string }
  | { kind: "delete"; id: string; keptAt: number };

export type KeptPreferenceEditResult =
  /** `listing` is null when the change was made but reading back failed: read again. */
  | { status: "ok"; listing: KeptPreferencesListing | null }
  | {
      status: "refused";
      reason: "missing" | "changed" | "invalid" | "full" | "error";
      message: string;
    };

/** One preference, in characters. A preference is a sentence or two, not a note. */
export const KEPT_PREFERENCE_MAX_CHARS = 500;
/** How many one scope keeps. */
export const KEPT_PREFERENCES_MAX_COUNT = 100;
/** All of one scope's preferences together, in characters. */
export const KEPT_PREFERENCES_MAX_TOTAL_CHARS = 8000;
