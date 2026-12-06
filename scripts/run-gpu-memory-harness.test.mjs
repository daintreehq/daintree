import { describe, it, expect } from "vitest";
import {
  E2E_SKIP_FIRST_RUN_DIALOGS_ARG,
  GPU_MEMORY_HARNESS_ARG,
} from "../electron/setup/runtimeFlags.ts";
import {
  GPU_MEMORY_HARNESS_CONFIG_ENV,
  parseGpuMemoryHarnessConfig,
} from "../electron/services/gpuMemoryHarnessMeasurement.ts";
import {
  CONFIG_ENV,
  HARNESS_ARGS,
  cellConfig,
  cellName,
  harnessArgs,
  judgeRun,
  parseArgs,
  summariseRuns,
} from "./run-gpu-memory-harness.mjs";

describe("launch contract", () => {
  it("speaks the app's flag and environment names", () => {
    expect(HARNESS_ARGS).toContain(GPU_MEMORY_HARNESS_ARG);
    expect(HARNESS_ARGS).toContain(E2E_SKIP_FIRST_RUN_DIALOGS_ARG);
    expect(CONFIG_ENV).toBe(GPU_MEMORY_HARNESS_CONFIG_ENV);
  });

  it("never turns the GPU off: the GPU process is what it measures", () => {
    const args = harnessArgs(parseArgs(["--scale=1"]).options);
    expect(args).not.toContain("--disable-gpu");
    expect(args).toContain("--force-device-scale-factor=1");
  });

  it("builds a config the app accepts", () => {
    for (const argv of [[], ["--cached=0", "--terminals=0"], ["--evict", "--memory-infra"]]) {
      const parsed = parseArgs(argv);
      expect(parsed.errors).toBeUndefined();
      expect(
        parseGpuMemoryHarnessConfig(JSON.stringify(cellConfig(parsed.options)))
      ).toHaveProperty("config");
    }
  });
});

describe("parseArgs", () => {
  it("reads every option", () => {
    const { options } = parseArgs([
      "--cached=2",
      "--terminals=0",
      "--size=2400x1400",
      "--scale=1",
      "--dwell=10,60",
      "--evict",
      "--readings=5",
      "--runs=3",
      "--label=aa",
      "--chromium-arg=--enable-logging",
    ]);
    expect(options).toMatchObject({
      cached: 2,
      terminals: 0,
      width: 2400,
      height: 1400,
      scale: 1,
      dwell: [10, 60],
      evict: true,
      readings: 5,
      runs: 3,
      label: "aa",
      chromiumArgs: ["--enable-logging"],
    });
    expect(cellName(options)).toBe("aa-k2-t0-2400x1400-dpr1");
    expect(cellConfig(options).dwellMs).toEqual([10_000, 60_000]);
  });

  it("rejects bad values and unknown flags", () => {
    for (const arg of [
      "--cached=5",
      "--size=big",
      "--scale=4",
      "--dwell=60,10",
      "--evict=false",
      "--runs=0",
      "--chromium-arg=enable-logging",
      "--nope",
    ]) {
      expect(parseArgs([arg]).errors, arg).toBeDefined();
    }
  });

  it("refuses eviction with nothing cached", () => {
    expect(parseArgs(["--cached=0", "--evict"]).errors).toBeDefined();
  });
});

describe("judgeRun", () => {
  const ok = { valid: true, failures: [] };
  const output = "[GPU-MEMORY-HARNESS] COMPLETE";

  it("counts a clean run", () => {
    expect(judgeRun({ code: 0, signal: null, output, timedOut: false }, ok)).toBeNull();
  });

  it("names why a run does not count", () => {
    expect(judgeRun({ code: 0, output, timedOut: true }, ok)).toBe("timed out");
    expect(judgeRun({ code: 0, output, timedOut: false }, null)).toBe("no RESULT line");
    expect(
      judgeRun({ code: 1, output, timedOut: false }, { valid: false, failures: ["a", "b"] })
    ).toBe("a; b");
    expect(judgeRun({ code: 1, signal: null, output, timedOut: false }, ok)).toMatch(/code 1/);
  });
});

describe("summariseRuns", () => {
  it("aggregates each sample label across runs", () => {
    const run = (mb) => ({
      samples: [
        {
          label: "cached@35s",
          gpu: {
            footprintMb: mb,
            iosurfaceDirtyMb: mb / 2,
            iosurfaceRegions: 10,
            vmmap: { IOSurface: { residentMb: mb / 2 } },
          },
        },
      ],
    });
    const summary = summariseRuns([run(100), run(300), run(200)]);
    expect(summary["cached@35s"].footprintMb).toEqual({ n: 3, min: 100, median: 200, max: 300 });
    expect(summary["cached@35s"].vmmapIOSurfaceResidentMb.median).toBe(100);
  });
});
