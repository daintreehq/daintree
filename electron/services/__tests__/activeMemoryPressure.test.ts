import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVE_PRESSURE_STALE_MS,
  readActiveMemoryPressure,
  recordActiveMemoryPressure,
  resetActiveMemoryPressureForTesting,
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
});
