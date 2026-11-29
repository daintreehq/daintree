import { SWAP_PRESSURE_STALE_MS } from "./systemSwapPressure.js";

/**
 * Whether the latest system sample shows memory pressure happening now, for a
 * workspace host given up during an episode to tell when to try again (#18295).
 * Leaf module with no runtime imports beyond a constant, for the same reason as
 * `systemSwapPressure.ts`.
 *
 * Stricter than the watchdog's reading on purpose: swap occupancy alone stays
 * high on a Mac for days after an episode (#18273), so "active" means a kernel
 * warning or worse, or swap the monitor sees as a cause right now (growing on
 * Darwin, over its hysteresis band elsewhere).
 */
export const ACTIVE_PRESSURE_STALE_MS = SWAP_PRESSURE_STALE_MS;

export interface ActiveMemoryPressureReading {
  active: boolean;
  /** Wall-clock start of the sample; distinct samples have distinct times. */
  sampledAt: number;
}

let reading: ActiveMemoryPressureReading | null = null;

/** Null is an undecided sample: it replaces the reading, so it breaks a clear run. */
export function recordActiveMemoryPressure(
  active: boolean | null,
  sampledAt: number = Date.now()
): void {
  reading = active === null ? null : { active, sampledAt };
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
}
