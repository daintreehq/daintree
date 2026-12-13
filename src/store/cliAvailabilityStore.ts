import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import type {
  CliAvailability,
  AgentAvailabilityState,
  AgentCliDetails,
  CliAvailabilitySnapshot,
} from "@shared/types";
import { cliAvailabilityClient } from "@/clients";
import type { UnversionedCliCheck } from "@/clients/cliAvailabilityClient";
import { getAgentIds } from "@/config/agents";
import { isElectronAvailable } from "@/hooks/useElectron";
import { safeJSONParse } from "./persistence/safeStorage";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { resetCliHostSync, trackCliHostSync } from "./cliHostSync";

interface CliAvailabilityState {
  availability: CliAvailability;
  /**
   * Per-agent detection metadata (resolved path, probe source, authConfirmed).
   * Populated alongside `availability` by each refresh. Kept separate from
   * `availability` so the IPC surface stays stable and consumers that only
   * need the coarse state don't subscribe to detail churn.
   */
  details: AgentCliDetails;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  isInitialized: boolean;
  /** When this view's own last read of the host succeeded, on its clock; the throttle's. */
  lastCheckedAt: number | null;
  /**
   * When the host published the check this view holds, on the host's clock.
   * `null` while it holds only the cache or nothing.
   */
  checkedAt: number | null;
  /**
   * True once a real availability result has been applied (from cache or IPC).
   * Distinct from `isInitialized`, which flips after the first IPC call
   * regardless of outcome. Consumers that hide UI during the initial
   * detection race should watch this instead.
   */
  hasRealData: boolean;
}

interface CliAvailabilityActions {
  initialize: () => Promise<void>;
  /**
   * Probe CLI availability again. Pass `force: true` for explicit user
   * gestures (e.g. the Refresh button in AgentSettings) so the 30s throttle
   * — which exists to absorb passive triggers like tray-open and focus —
   * does not swallow the request.
   */
  refresh: (force?: boolean) => Promise<void>;
  /**
   * Probe again with a check that starts after this call, waiting out one that
   * is already running instead of joining it: for when what the probe checks has
   * changed, such as a reloaded configuration's agents. Calls made while it
   * waits share the one check.
   */
  recheck: () => Promise<void>;
  /**
   * Take the host's latest check without probing again, for when the host has
   * just checked, such as after the copy an agent launches changed.
   */
  syncFromHost: () => Promise<void>;
  /** Take a check the host published for every view, if newer than the one held (#18466). */
  applyHostSnapshot: (snapshot: CliAvailabilitySnapshot) => void;
}

type CliAvailabilityStore = CliAvailabilityState & CliAvailabilityActions;

function defaultAvailability(): CliAvailability {
  return Object.fromEntries(getAgentIds().map((id) => [id, "missing"])) as CliAvailability;
}

// v2 evicts stale false-positive `ready` states cached under the pre-#5641
// npx-cache probe (see CliAvailabilityService.probeNpmGlobal). Bump on any
// future probe semantics change that could invert a prior verdict.
const CACHE_STORAGE_KEY = "daintree:cliAvailability:v3";
// Stale cache is still shown but triggers a synchronous refresh on init.
const CACHE_STALE_AFTER_MS = 24 * 60 * 60 * 1000; // 24h
// Short-window throttle for mid-session refreshes (tray-open, visibility,
// focus). Keeps rapid triggers from spamming IPC; longer-term staleness is
// governed by CACHE_STALE_AFTER_MS during initialize.
const REFRESH_THROTTLE_MS = 30 * 1000;

const VALID_STATES: ReadonlySet<AgentAvailabilityState> = new Set<AgentAvailabilityState>([
  "ready",
  "installed",
  "missing",
  "blocked",
  "unauthenticated",
]);

interface PersistedCache {
  availability: CliAvailability;
  lastCheckedAt: number;
}

function loadCache(): PersistedCache | null {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
    const parsed = safeJSONParse<unknown>(
      raw,
      { store: "cliAvailabilityStore", key: CACHE_STORAGE_KEY },
      null
    );
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("availability" in parsed) ||
      !("lastCheckedAt" in parsed)
    ) {
      return null;
    }
    const availability = (parsed as PersistedCache).availability;
    const lastCheckedAt = (parsed as PersistedCache).lastCheckedAt;
    if (!availability || typeof availability !== "object" || typeof lastCheckedAt !== "number") {
      return null;
    }
    // Intersect cached agents with the currently registered set so that
    // deprecated / renamed agents don't leak back in.
    const current = getAgentIds();
    const sanitized: CliAvailability = {} as CliAvailability;
    let anyValid = false;
    for (const id of current) {
      const value = (availability as Record<string, unknown>)[id];
      if (typeof value === "string" && VALID_STATES.has(value as AgentAvailabilityState)) {
        (sanitized as Record<string, AgentAvailabilityState>)[id] = value as AgentAvailabilityState;
        anyValid = true;
      } else {
        (sanitized as Record<string, AgentAvailabilityState>)[id] = "missing";
      }
    }
    if (!anyValid) return null;
    return { availability: sanitized, lastCheckedAt };
  } catch {
    return null;
  }
}

function saveCache(availability: CliAvailability, lastCheckedAt: number) {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
  try {
    window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify({ availability, lastCheckedAt }));
  } catch {
    // Quota or access issues — cache is best-effort.
  }
}

let epoch = 0;
let initPromise: Promise<void> | null = null;
let refreshPromise: Promise<void> | null = null;
let recheckPromise: Promise<void> | null = null;
let syncSeq = 0;
// The published check this view holds. Answers and pushes reach a view by
// different routes (a remote link sends answers ahead of pushes), so only the
// revision says which of two is newer.
let held: { hostRunId: string; revision: number } | null = null;
// Counts checks taken, so an older host's read can tell one landed while it ran.
let taken = 0;

export const useCliAvailabilityStore = create<CliAvailabilityStore>()(
  subscribeWithSelector((set, get) => {
    // Availability and details always arrive together, so the UI never shows a
    // "Needs Setup" nudge for an agent whose availability already reads ready.
    const take = (check: CliAvailabilitySnapshot | UnversionedCliCheck): void => {
      taken++;
      if (check.revision === null) {
        // Nothing orders it but the link, which hands answers over in the order
        // the host served them, so it lands as answers did before versions.
        held = null;
        saveCache(check.availability, Date.now());
        set({
          availability: check.availability,
          // `null` when the details read failed: a transient error shouldn't
          // wipe the sign-in nudge.
          ...(check.details === null ? {} : { details: check.details }),
          // A read can't say when its check ran, so the time the view had stands.
          checkedAt: check.checkedAt ?? get().checkedAt,
          hasRealData: true,
        });
        return;
      }
      if (held !== null && held.hostRunId === check.hostRunId && check.revision <= held.revision) {
        return;
      }
      held = { hostRunId: check.hostRunId, revision: check.revision };
      saveCache(check.availability, Date.now());
      set({
        availability: check.availability,
        details: check.details,
        checkedAt: check.checkedAt,
        hasRealData: true,
      });
    };

    return {
      availability: defaultAvailability(),
      details: {},
      isLoading: true,
      isRefreshing: false,
      error: null,
      isInitialized: false,
      lastCheckedAt: null,
      checkedAt: null,
      hasRealData: false,

      initialize: () => {
        if (get().isInitialized) return Promise.resolve();
        if (initPromise) return initPromise;

        // Hydrate from localStorage before kicking off the IPC call. This kills
        // the first-paint toolbar flicker: cached pins render immediately and
        // only reconcile when the fresh result lands.
        //
        // Deliberately omit `lastCheckedAt` so the 30s refresh throttle only
        // kicks in after a successful *live* probe this session. Persisting
        // the cached timestamp would mute the first mid-session refresh after
        // a relaunch (and, with clock skew, could suppress refreshes
        // indefinitely).
        const cached = loadCache();
        // Not over a check the host already pushed: the cache is one blob for
        // every window on this machine, whichever host wrote it.
        if (cached && get().checkedAt === null) {
          set({
            availability: cached.availability,
            hasRealData: true,
          });
        }

        if (!isElectronAvailable()) {
          set({ isLoading: false, isInitialized: true });
          return Promise.resolve();
        }

        const myEpoch = epoch;
        initPromise = (async () => {
          try {
            set({ isLoading: true, error: null });
            const check = await cliAvailabilityClient.snapshot("refresh");
            if (epoch === myEpoch) {
              take(check);
              set({ isLoading: false, isInitialized: true, lastCheckedAt: Date.now() });
            }
          } catch (e) {
            if (epoch === myEpoch) {
              set({
                error: formatErrorMessage(e, "Failed to check CLI availability"),
                isLoading: false,
                isInitialized: true,
              });
            }
          } finally {
            if (epoch === myEpoch) {
              initPromise = null;
            }
          }
        })();

        return initPromise;
      },

      refresh: (force = false) => {
        // If init is still in-flight, join it rather than firing a duplicate IPC call.
        if (initPromise) return initPromise;

        // Skip if the last successful probe landed within the throttle window.
        // Failed refreshes do not set lastCheckedAt, so they stay retryable.
        // Explicit user gestures pass `force: true` to bypass the window.
        if (!force) {
          const { lastCheckedAt } = get();
          if (lastCheckedAt !== null && Date.now() - lastCheckedAt < REFRESH_THROTTLE_MS) {
            return Promise.resolve();
          }
        }

        if (refreshPromise) return refreshPromise;

        if (!isElectronAvailable()) return Promise.resolve();

        const myEpoch = epoch;
        refreshPromise = (async () => {
          try {
            set({ isRefreshing: true, error: null });
            const check = await cliAvailabilityClient.snapshot("refresh");
            if (epoch === myEpoch) {
              take(check);
              set({ isRefreshing: false, error: null, lastCheckedAt: Date.now() });
            }
          } catch (e) {
            if (epoch === myEpoch) {
              set({
                error: formatErrorMessage(e, "Failed to refresh CLI availability"),
                isRefreshing: false,
              });
            }
            throw e;
          } finally {
            if (epoch === myEpoch) {
              refreshPromise = null;
            }
          }
        })();

        return refreshPromise;
      },

      recheck: () => {
        if (recheckPromise) return recheckPromise;
        if (!initPromise && !refreshPromise) return get().refresh(true);
        const myEpoch = epoch;
        const run: Promise<void> = Promise.allSettled([initPromise, refreshPromise]).then(() => {
          // Cleared before its own check starts, so a call made from here on waits
          // for that check rather than sharing it.
          if (recheckPromise === run) recheckPromise = null;
          if (epoch !== myEpoch) return;
          return get().refresh(true);
        });
        recheckPromise = run;
        return run;
      },

      syncFromHost: () => {
        if (!isElectronAvailable()) return Promise.resolve();
        const mySeq = ++syncSeq;
        const myEpoch = epoch;
        const isCurrent = () => mySeq === syncSeq && epoch === myEpoch;
        const run = (async () => {
          // A check begun before the host's would answer after this read and put
          // back what launched before. A waiting recheck probes after this read
          // would start, so this read would put its older answer back over it.
          await Promise.allSettled([initPromise, refreshPromise, recheckPromise]);
          if (!isCurrent()) return;
          try {
            const takenBefore = taken;
            const check = await cliAvailabilityClient.snapshot("read");
            if (!isCurrent()) return;
            // An older host's read is two calls, so a refresh's answer can land
            // between them; anything taken meanwhile is at least as new.
            if (check.revision === null && taken !== takenBefore) return;
            take(check);
            set({ lastCheckedAt: Date.now() });
          } catch {
            // The view keeps what it had until its next refresh, as after any failed read.
          }
        })();
        // Recorded before anything else runs, so a launch begun after the change
        // was heard waits for this read.
        trackCliHostSync(run);
        return run;
      },

      applyHostSnapshot: (snapshot) => {
        take(snapshot);
      },
    };
  })
);

export function cleanupCliAvailabilityStore() {
  epoch++;
  initPromise = null;
  refreshPromise = null;
  recheckPromise = null;
  held = null;
  taken = 0;
  resetCliHostSync();
  useCliAvailabilityStore.setState({
    availability: defaultAvailability(),
    details: {},
    isLoading: true,
    isRefreshing: false,
    error: null,
    isInitialized: false,
    lastCheckedAt: null,
    checkedAt: null,
    hasRealData: false,
  });
}

export function isCliAvailabilityCacheStale(lastCheckedAt: number | null): boolean {
  if (lastCheckedAt === null) return true;
  return Date.now() - lastCheckedAt > CACHE_STALE_AFTER_MS;
}
