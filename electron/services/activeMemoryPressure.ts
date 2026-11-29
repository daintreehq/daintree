import { SWAP_PRESSURE_STALE_MS } from "./systemSwapPressure.js";

/**
 * Whether the latest system sample shows memory pressure happening now, for a
 * workspace host given up during an episode to tell when to try again (#18295).
 * Leaf module with no runtime imports beyond a constant, for the same reason as
 * `systemSwapPressure.ts`.
 *
 * Stricter than the watchdog's reading on purpose: swap stays occupied for
 * days after an episode (#18273), on Linux as on a Mac, so "active" means a
 * kernel warning or worse, or swap measured growing between two samples.
 */
export const ACTIVE_PRESSURE_STALE_MS = SWAP_PRESSURE_STALE_MS;

export interface ActiveMemoryPressureReading {
  active: boolean;
  /** Wall-clock start of the sample; distinct samples have distinct times. */
  sampledAt: number;
}

/** How long the start times of active samples are kept for {@link wasMemoryPressureActiveBetween}. */
export const ACTIVE_PRESSURE_HISTORY_MS = 60 * 60_000;

let reading: ActiveMemoryPressureReading | null = null;
/** Start times of recent samples that said active, oldest first. */
let activeSampleTimes: number[] = [];

/** Null is an undecided sample: it replaces the reading, so it breaks a clear run. */
export function recordActiveMemoryPressure(
  active: boolean | null,
  sampledAt: number = Date.now()
): void {
  reading = active === null ? null : { active, sampledAt };
  if (active !== true) return;
  // By age only: a clock that stepped back must not erase what was seen.
  activeSampleTimes = activeSampleTimes.filter((t) => sampledAt - t <= ACTIVE_PRESSURE_HISTORY_MS);
  activeSampleTimes.push(sampledAt);
}

/**
 * Whether any sample started within `[from, to]` said active. Later clear
 * samples don't erase one, so a crash loop can ask what its whole span saw.
 */
export function wasMemoryPressureActiveBetween(from: number, to: number): boolean {
  return activeSampleTimes.some((t) => t >= from && t <= to);
}

/**
 * The fresh reading, or null when there is none: no sample yet, the last one
 * was undecided, or it has gone stale. A clock that stepped backwards is no
 * evidence the reading is still fresh.
 */
export function readActiveMemoryPressure(
  now: number = Date.now()
): ActiveMemoryPressureReading | null {
  if (reading === null) return null;
  const ageMs = now - reading.sampledAt;
  if (ageMs >= 0 && ageMs <= ACTIVE_PRESSURE_STALE_MS) return reading;
  reading = null;
  return null;
}

export function resetActiveMemoryPressureForTesting(): void {
  reading = null;
  activeSampleTimes = [];
}
