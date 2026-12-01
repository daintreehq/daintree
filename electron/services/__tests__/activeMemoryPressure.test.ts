import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVE_PRESSURE_HISTORY_MS,
  ACTIVE_PRESSURE_STALE_MS,
  readActiveMemoryPressure,
  recordActiveMemoryPressure,
  resetActiveMemoryPressureForTesting,
  wasMemoryPressureActiveBetween,
} from "../activeMemoryPressure.js";

describe("activeMemoryPressure", () => {
  afterEach(() => resetActiveMemoryPressureForTesting());

  it("has no reading before the first sample", () => {
    expect(readActiveMemoryPressure(1_000)).toBeNull();
  });

  it("holds a reading with its sample time until it goes stale, then drops it for good", () => {
    recordActiveMemoryPressure(false, 1_000);
    expect(readActiveMemoryPressure(1_000 + ACTIVE_PRESSURE_STALE_MS)).toEqual({
      active: false,
      sampledAt: 1_000,
    });
    expect(readActiveMemoryPressure(1_000 + ACTIVE_PRESSURE_STALE_MS + 1)).toBeNull();
    expect(readActiveMemoryPressure(1_000)).toBeNull();
  });

  it("lets an undecided sample replace the reading, so it breaks a run of clear ones", () => {
    recordActiveMemoryPressure(false, 1_000);
    expect(readActiveMemoryPressure(1_000)?.active).toBe(false);
    recordActiveMemoryPressure(null, 61_000);
    expect(readActiveMemoryPressure(61_000)).toBeNull();
  });

  it("has no reading once the clock steps back past the sample", () => {
    recordActiveMemoryPressure(true, 30_000);
    expect(readActiveMemoryPressure(29_999)).toBeNull();
    // Dropped, not just hidden: the original clock no longer finds it.
    expect(readActiveMemoryPressure(30_000)).toBeNull();
  });

  it("remembers active samples through later clear and undecided ones", () => {
    recordActiveMemoryPressure(true, 10_000);
    recordActiveMemoryPressure(false, 70_000);
    recordActiveMemoryPressure(null, 130_000);
    expect(wasMemoryPressureActiveBetween(0, 200_000)).toBe(true);
    expect(wasMemoryPressureActiveBetween(10_000, 10_000)).toBe(true);
    expect(wasMemoryPressureActiveBetween(10_001, 200_000)).toBe(false);
    expect(wasMemoryPressureActiveBetween(0, 9_999)).toBe(false);
  });

  it("forgets active samples older than the history window", () => {
    recordActiveMemoryPressure(true, 10_000);
    recordActiveMemoryPressure(true, 10_000 + ACTIVE_PRESSURE_HISTORY_MS + 1);
    expect(wasMemoryPressureActiveBetween(0, 10_000)).toBe(false);
    expect(wasMemoryPressureActiveBetween(0, 10_000 + ACTIVE_PRESSURE_HISTORY_MS + 1)).toBe(true);
  });

  it("keeps an active sample when the clock steps back before the next one", () => {
    recordActiveMemoryPressure(true, 100_000);
    recordActiveMemoryPressure(true, 40_000);
    expect(wasMemoryPressureActiveBetween(100_000, 100_000)).toBe(true);
    expect(wasMemoryPressureActiveBetween(40_000, 40_000)).toBe(true);
  });
});
