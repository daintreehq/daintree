import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spread } from "../../../e2e/helpers/cachedProjectStreaming";
import { compareRow, main, parseArms } from "../cached-project-streaming-compare";

let dir: string;
let out: string[];
let err: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cached-view-compare-"));
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
  vi.spyOn(console, "error").mockImplementation((line: string) => void err.push(line));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function run(
  name: string,
  relayBytes: number,
  overrides: { gitHead?: string; agents?: number; valid?: boolean } = {}
): string {
  const file = path.join(dir, `${name}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      schema: 1,
      label: name,
      gitHead: overrides.gitHead ?? "abc",
      valid: overrides.valid ?? true,
      machine: { cpu: "Test CPU", cores: 8 },
      config: {
        rate: { name: "fleet", framesPerSec: 20, linesPerFrame: 1 },
        cachedProjects: 2,
        agentsPerProject: overrides.agents ?? 2,
        windowMs: 1000,
      },
      windows: [
        {
          index: 0,
          elapsedMs: 1000,
          processes: [],
          gpu: { footprintKb: null, ioSurfaceResidentKb: null },
          renderers: [],
          main: { lagP50Ms: 1, lagP99Ms: 2, lagMaxMs: 3, relayBytes },
        },
      ],
      switches: null,
      soak: null,
    })
  );
  return file;
}

describe("parseArms", () => {
  it("reads runs, and before/after in either order", () => {
    expect(parseArms(["a", "b"])).toEqual({ runs: ["a", "b"] });
    expect(parseArms(["--after", "c", "--before", "a", "b"])).toEqual({
      before: ["a", "b"],
      after: ["c"],
    });
  });

  it("refuses an empty arm, a stray path before the flags, or one flag alone", () => {
    for (const argv of [
      [],
      ["--before", "--after", "a"],
      ["x", "--before", "a", "--after", "b"],
      ["--before", "a"],
      ["--before", "a", "--before", "b"],
    ]) {
      expect(() => parseArms(argv), argv.join(" ")).toThrow(/usage/);
    }
  });
});

describe("compareRow", () => {
  it("says insufficient when either side has no reading, never that ranges overlap", () => {
    expect(compareRow("m", spread([]), spread([1, 2]))).toMatch(/insufficient$/);
  });

  it("gives a signed difference, not a ratio, when a median is not positive", () => {
    const row = compareRow("slope", spread([-2, -2]), spread([3, 3]));
    expect(row).toContain("Δ+5.0");
    expect(row).not.toContain("×");
    expect(row).toContain("ranges separate");
  });
});

describe("main", () => {
  it("prints the A-vs-A spread of one build's runs", () => {
    expect(main([run("a", 10 * 1024), run("b", 12 * 1024)])).toBe(0);
    expect(out.find((l) => l.startsWith("main.relayKBps"))).toMatch(/n= {2}2 .*resolves-2x/);
  });

  it("refuses a run whose apparatus checks failed", () => {
    expect(main([run("a", 10 * 1024), run("broken", 0, { valid: false })])).toBe(1);
    expect(err.join("\n")).toContain("broken.json");
  });

  it("refuses A-vs-A runs from different builds", () => {
    expect(main([run("a", 1024), run("b", 1024, { gitHead: "def" })])).toBe(1);
    expect(err.join("\n")).toMatch(/different builds/);
  });

  it("never pools or compares different workloads", () => {
    const before = run("a", 1024);
    const after = run("b", 2048, { agents: 4 });
    expect(main(["--before", before, "--after", after])).toBe(1);
    expect(err.join("\n")).toMatch(/share no workload/);
  });

  it("compares medians of matching workloads", () => {
    expect(main(["--before", run("a", 1024), "--after", run("b", 3072)])).toBe(0);
    expect(out.find((l) => l.startsWith("main.relayKBps"))).toContain("×3.00");
  });
});
