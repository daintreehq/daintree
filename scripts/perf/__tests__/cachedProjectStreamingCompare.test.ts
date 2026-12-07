import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESULT_SCHEMA, spread } from "../../../e2e/helpers/cachedProjectStreaming";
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
  overrides: {
    gitHead?: string | null;
    agents?: number;
    valid?: boolean;
    schema?: number;
    windows?: number;
    workload?: "agent" | "plain";
    plainDeliveryRollback?: boolean;
    agentDeliveryRollback?: boolean;
  } = {}
): string {
  const file = path.join(dir, `${name}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      schema: overrides.schema ?? RESULT_SCHEMA,
      label: name,
      gitHead: overrides.gitHead === undefined ? "abc" : overrides.gitHead,
      ...(overrides.valid === undefined ? { valid: true } : { valid: overrides.valid }),
      machine: { cpu: "Test CPU", cores: 8 },
      config: {
        rate: { name: "fleet", framesPerSec: 20, linesPerFrame: 1 },
        cachedProjects: 2,
        agentsPerProject: overrides.agents ?? 2,
        windows: overrides.windows ?? 1,
        windowMs: 1000,
        ...(overrides.workload && { workload: overrides.workload }),
        ...(overrides.plainDeliveryRollback !== undefined && {
          plainDeliveryRollback: overrides.plainDeliveryRollback,
        }),
        ...(overrides.agentDeliveryRollback !== undefined && {
          agentDeliveryRollback: overrides.agentDeliveryRollback,
        }),
      },
      windows: [
        {
          index: 0,
          elapsedMs: 1000,
          mainSpanMs: 1000,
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

  it("gives a signed difference, not a ratio, when either side touches zero or goes negative", () => {
    const row = compareRow("slope", spread([-2, -2]), spread([3, 3]));
    expect(row).toContain("Δ+5.0");
    expect(row).not.toContain("×");
    expect(row).toContain("ranges separate");
    expect(compareRow("slope", spread([-1, 2, 3]), spread([4, 4]))).toContain("Δ+2.0");
    expect(compareRow("slope", spread([0, 5, 5]), spread([1, 1]))).toContain("Δ-4.0");
  });

  it("puts each side's median in its column and the ratio of medians after", () => {
    expect(compareRow("m", spread([1, 2, 9]), spread([4, 6, 20]))).toMatch(
      /^m\s+2\.0 →\s+6\.0\s+×3\.00\s+ranges overlap/
    );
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

  it("refuses a result from another schema, whose metrics mean something else", () => {
    expect(main([run("a", 1024), run("old", 1024, { schema: 1 })])).toBe(1);
    expect(err.join("\n")).toMatch(/old\.json is result schema 1/);
  });

  it("refuses an empty results directory rather than printing nothing", () => {
    expect(main([dir])).toBe(1);
    expect(err.join("\n")).toMatch(/no results/);
  });

  it("refuses one side of a comparison mixing builds", () => {
    const before = [run("a", 1024), run("b", 1024, { gitHead: "def" })];
    expect(main(["--before", ...before, "--after", run("c", 2048)])).toBe(1);
    expect(err.join("\n")).toMatch(/different builds/);
  });

  it("refuses A-vs-A runs from different builds", () => {
    expect(main([run("a", 1024), run("b", 1024, { gitHead: "def" })])).toBe(1);
    expect(err.join("\n")).toMatch(/different builds/);
  });

  it("refuses a side whose workloads come from different builds", () => {
    expect(main([run("a", 1024), run("b", 1024, { gitHead: "def", agents: 4 })])).toBe(1);
    expect(err.join("\n")).toMatch(/different builds/);
  });

  it("refuses a run that records no build", () => {
    expect(main([run("a", 1024, { gitHead: null })])).toBe(1);
    expect(err.join("\n")).toMatch(/records no build/);
  });

  it("keeps runs with a different window schedule apart", () => {
    expect(main([run("a", 1024), run("b", 1024, { windows: 3 })])).toBe(0);
    expect(out.filter((l) => l.startsWith("\n── A-vs-A"))).toHaveLength(2);
  });

  it("never pools or compares different workloads", () => {
    const before = run("a", 1024);
    const after = run("b", 2048, { agents: 4 });
    expect(main(["--before", before, "--after", after])).toBe(1);
    expect(err.join("\n")).toMatch(/share no workload/);
  });

  it("never compares plain terminals with agents, and reads an unmarked run as agents", () => {
    expect(
      main(["--before", run("a", 1024), "--after", run("b", 2048, { workload: "plain" })])
    ).toBe(1);
    expect(err.join("\n")).toMatch(/share no workload/);
    expect(
      main(["--before", run("c", 1024), "--after", run("d", 2048, { workload: "agent" })])
    ).toBe(0);
  });

  it("keeps the plain-delivery rollback out of the default's pool, but compares the two", () => {
    const rollback = run("a", 1024, { workload: "plain", plainDeliveryRollback: true });
    const skip = run("b", 0, { workload: "plain", plainDeliveryRollback: false });
    expect(main([rollback, skip])).toBe(1);
    expect(err.join("\n")).toMatch(/mix a delivery rollback/);
    expect(main(["--before", rollback, "--after", skip])).toBe(0);
    // A result from before the switch existed ran today's delivery.
    expect(main([rollback, run("c", 1024, { workload: "plain" })])).toBe(0);
    expect(main([skip, run("d", 0, { workload: "plain" })])).toBe(1);
  });

  it("keeps the agent-delivery rollback out of the default's pool, but compares the two (#18369)", () => {
    const flags = { plainDeliveryRollback: false };
    const rollback = run("a", 1024, { ...flags, agentDeliveryRollback: true });
    const skip = run("b", 0, { ...flags, agentDeliveryRollback: false });
    expect(main([rollback, skip])).toBe(1);
    expect(err.join("\n")).toMatch(/mix a delivery rollback/);
    expect(main(["--before", rollback, "--after", skip])).toBe(0);
    // A result from before the switch existed fed agents' cached views.
    expect(main([rollback, run("c", 1024, flags)])).toBe(0);
    expect(main([skip, run("d", 0, flags)])).toBe(1);
  });

  it("compares medians of matching workloads, pooling every run on a side", () => {
    const after = [run("b", 2048), run("c", 4096)];
    expect(main(["--before", run("a", 1024), "--after", ...after])).toBe(0);
    expect(out.find((l) => l.startsWith("main.relayKBps "))).toContain("×3.00");
  });
});
