import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { fileURLToPath } from "url";
import {
  checkShrinkageGuard,
  aggregateByRule,
  checkByRule,
  compareSrcFileSets,
  findErrorLevelSkips,
  findMisplacedDirectives,
  oxlintResultsFromReport,
  resolveOxlintBin,
} from "./lint-ratchet.mjs";

// These import the pure helpers directly from the script — the `invokedDirectly`
// guard means importing the module does not spawn ESLint or touch the baseline.

const UPDATE_SHRINKAGE_THRESHOLD = 0.1;

describe("lint-ratchet shrinkage guard", () => {
  describe("UPDATE_SHRINKAGE_THRESHOLD = 0.1", () => {
    it("passes when warnings decrease by exactly 10%", () => {
      // prior=100, new=90 → drop=0.10 exactly → not > 0.1
      const result = checkShrinkageGuard(100, 90, false);
      expect(result.blocked).toBe(false);
    });

    it("blocks when warnings decrease by more than 10%", () => {
      // prior=100, new=89 → drop=0.11 > 0.1
      const result = checkShrinkageGuard(100, 89, false);
      expect(result.blocked).toBe(true);
      expect(result.message).toContain("::error::refusing to update baseline");
      expect(result.message).toContain("11.0% shrinkage");
      expect(result.message).toContain("10% threshold");
    });

    it("passes when warnings increase", () => {
      const result = checkShrinkageGuard(90, 100, false);
      expect(result.blocked).toBe(false);
    });
  });

  describe("--force flag", () => {
    it("bypasses the guard when --force is true", () => {
      // 30% drop → would normally block
      const result = checkShrinkageGuard(100, 70, true);
      expect(result.blocked).toBe(false);
    });
  });

  describe("threshold boundary values", () => {
    it("just over 10%: prior=1000 new=899 → 10.1%, blocks", () => {
      const result = checkShrinkageGuard(1000, 899, false);
      expect(result.blocked).toBe(true);
    });
  });
});

describe("aggregateByRule", () => {
  const mkFile = (filePath, messages) => ({ filePath, messages });

  it("tallies severity-1 warnings per rule across files", () => {
    const results = [
      mkFile("/src/a.ts", [
        { severity: 1, ruleId: "@typescript-eslint/no-explicit-any" },
        { severity: 1, ruleId: "no-console" },
      ]),
      mkFile("/src/b.ts", [{ severity: 1, ruleId: "@typescript-eslint/no-explicit-any" }]),
    ];
    expect(aggregateByRule(results)).toEqual({
      "@typescript-eslint/no-explicit-any": 2,
      "no-console": 1,
    });
  });

  it("excludes severity-2 (error) messages", () => {
    const results = [
      mkFile("/src/a.ts", [
        { severity: 2, ruleId: "no-debugger" },
        { severity: 1, ruleId: "no-console" },
      ]),
    ];
    expect(aggregateByRule(results)).toEqual({ "no-console": 1 });
  });

  it("excludes messages with null ruleId (parse errors, unused directives)", () => {
    const results = [
      mkFile("/src/a.ts", [
        { severity: 1, ruleId: null },
        { severity: 1, ruleId: "no-console" },
      ]),
    ];
    expect(aggregateByRule(results)).toEqual({ "no-console": 1 });
  });

  it("returns keys sorted for deterministic diffs", () => {
    const results = [
      mkFile("/src/a.ts", [
        { severity: 1, ruleId: "zebra-rule" },
        { severity: 1, ruleId: "alpha-rule" },
        { severity: 1, ruleId: "@scope/mid-rule" },
      ]),
    ];
    expect(Object.keys(aggregateByRule(results))).toEqual([
      "@scope/mid-rule",
      "alpha-rule",
      "zebra-rule",
    ]);
  });

  it("returns an empty object when there are no warnings", () => {
    const results = [mkFile("/src/a.ts", [{ severity: 2, ruleId: "no-debugger" }])];
    expect(aggregateByRule(results)).toEqual({});
  });

  it("counts a ruleId that collides with an Object prototype member", () => {
    const results = [
      mkFile("/src/a.ts", [
        { severity: 1, ruleId: "constructor" },
        { severity: 1, ruleId: "toString" },
        { severity: 1, ruleId: "constructor" },
      ]),
    ];
    expect(aggregateByRule(results)).toEqual({ constructor: 2, toString: 1 });
  });
});

describe("checkByRule", () => {
  it("flags a rule whose live count exceeds the baseline (warning-shift)", () => {
    const baseline = { "no-console": 5, "no-explicit-any": 10 };
    const live = { "no-console": 7, "no-explicit-any": 10 };
    const { regressed, disappeared, newRules } = checkByRule(baseline, live);
    expect(regressed).toEqual([{ rule: "no-console", from: 5, to: 7, delta: 2 }]);
    expect(disappeared).toEqual([]);
    expect(newRules).toEqual([]);
  });

  it("flags a rule present in the baseline but absent from live as disappeared", () => {
    const baseline = { "no-console": 5, "no-explicit-any": 10 };
    const live = { "no-explicit-any": 10 };
    const { disappeared, regressed, newRules } = checkByRule(baseline, live);
    expect(disappeared).toEqual(["no-console"]);
    expect(regressed).toEqual([]);
    expect(newRules).toEqual([]);
  });

  it("flags a rule present in live but absent from baseline as new", () => {
    const baseline = { "no-console": 5 };
    const live = { "no-console": 5, "new-rule": 3 };
    const { newRules, regressed, disappeared } = checkByRule(baseline, live);
    expect(newRules).toEqual([{ rule: "new-rule", to: 3 }]);
    expect(regressed).toEqual([]);
    expect(disappeared).toEqual([]);
  });

  it("passes cleanly when every rule's live count is <= baseline and present", () => {
    const baseline = { "no-console": 5, "no-explicit-any": 10 };
    const live = { "no-console": 4, "no-explicit-any": 10 };
    const { disappeared, regressed, newRules } = checkByRule(baseline, live);
    expect(disappeared).toEqual([]);
    expect(regressed).toEqual([]);
    expect(newRules).toEqual([]);
  });

  it("detects the canonical warning-shift: total flat, one rule up, one rule down", () => {
    // Total is 15 in both, but no-console rose while no-explicit-any fell —
    // the flat total can't see this; the per-rule check must.
    const baseline = { "no-console": 5, "no-explicit-any": 10 };
    const live = { "no-console": 8, "no-explicit-any": 7 };
    const { regressed } = checkByRule(baseline, live);
    expect(regressed).toEqual([{ rule: "no-console", from: 5, to: 8, delta: 3 }]);
  });

  it("reports multiple simultaneous regressions", () => {
    const baseline = { a: 1, b: 2, c: 3 };
    const live = { a: 2, b: 5, c: 3 };
    const { regressed } = checkByRule(baseline, live);
    expect(regressed).toEqual([
      { rule: "a", from: 1, to: 2, delta: 1 },
      { rule: "b", from: 2, to: 5, delta: 3 },
    ]);
  });

  it("treats a prototype-named rule as a real new rule, not an inherited member", () => {
    // `"toString" in {}` is true — using Object.hasOwn avoids the false positive.
    const { newRules, disappeared } = checkByRule({}, { toString: 1 });
    expect(newRules).toEqual([{ rule: "toString", to: 1 }]);
    expect(disappeared).toEqual([]);
  });

  it("flags a prototype-named baseline rule as disappeared when absent from live", () => {
    const { disappeared, regressed } = checkByRule({ toString: 3 }, { "no-console": 1 });
    expect(disappeared).toEqual(["toString"]);
    expect(regressed).toEqual([]);
  });
});

describe("findErrorLevelSkips", () => {
  const configs = {
    "/repo/src/__tests__/a.test.ts": { rules: { "react-compiler/react-compiler": [1] } },
    "/repo/src/__tests__/b.test.ts": { rules: { "react-compiler/react-compiler": [2] } },
    "/repo/e2e/core/c.ts": {
      rules: { "react-compiler/react-compiler": "error", "no-console": [2] },
    },
    "/repo/src/store/prod.ts": { rules: { "react-compiler/react-compiler": [2] } },
  };
  const getConfig = async (filePath) => configs[filePath];

  it("reports skipped rules that are errors on test files", async () => {
    expect(await findErrorLevelSkips(Object.keys(configs), getConfig)).toEqual([
      { filePath: "/repo/src/__tests__/b.test.ts", ruleId: "react-compiler/react-compiler" },
      { filePath: "/repo/e2e/core/c.ts", ruleId: "react-compiler/react-compiler" },
    ]);
  });

  it("ignores production files and files with no config", async () => {
    expect(
      await findErrorLevelSkips(
        ["/repo/src/store/prod.ts", "/repo/src/__tests__/none.test.ts"],
        getConfig
      )
    ).toEqual([]);
  });
});

describe("oxlintResultsFromReport", () => {
  const span = (line) => [{ span: { offset: 0, length: 1, line, column: 3 } }];

  it("counts oxlint's typed findings under the ids ESLint gave those rules", () => {
    const results = oxlintResultsFromReport(
      {
        diagnostics: [
          {
            code: "typescript(no-floating-promises)",
            severity: "warning",
            message: "floating",
            filename: "src/a.ts",
            labels: span(4),
          },
          {
            code: "typescript(no-unsafe-type-assertion)",
            severity: "warning",
            message: "unsafe",
            filename: "src/a.ts",
            labels: span(9),
          },
          {
            code: "typescript(no-unsafe-type-assertion)",
            severity: "warning",
            message: "unsafe",
            filename: "src/__tests__/a.test.ts",
            labels: span(2),
          },
        ],
      },
      "/repo"
    );
    expect(results.map((file) => file.filePath)).toEqual([
      resolve("/repo", "src/a.ts"),
      resolve("/repo", "src/__tests__/a.test.ts"),
    ]);
    expect(
      results.map((file) =>
        file.messages.map(({ ruleId, line, column }) => `${ruleId}:${line}:${column}`)
      )
    ).toEqual([
      [
        "@typescript-eslint/no-floating-promises:4:3",
        "@typescript-eslint/no-unsafe-type-assertion:9:3",
      ],
      ["@typescript-eslint/no-unsafe-type-assertion:2:3"],
    ]);
    expect(aggregateByRule([results[0]])).toEqual({
      "@typescript-eslint/no-floating-promises": 1,
      "@typescript-eslint/no-unsafe-type-assertion": 1,
    });
  });

  it("keeps unused oxlint-disable and oxlint-enable as rule-less warnings and an error as severity 2", () => {
    const [file] = oxlintResultsFromReport(
      {
        diagnostics: [
          {
            severity: "warning",
            message: "Unused oxlint-disable directive (no problems were reported).",
            filename: "src/a.ts",
            labels: span(1),
          },
          {
            severity: "warning",
            message:
              "Unused oxlint-enable directive (no matching oxlint-disable directives were found for typescript/no-unsafe-type-assertion).",
            filename: "src/a.ts",
            labels: [{ span: { offset: 0, length: 1, line: 3, column: 18 } }],
          },
          {
            code: "typescript(no-floating-promises)",
            severity: "error",
            message: "floating",
            filename: "src/a.ts",
            labels: span(2),
          },
        ],
      },
      "/repo"
    );
    expect(
      file.messages.map(({ ruleId, severity, line, column }) => [ruleId, severity, line, column])
    ).toEqual([
      [null, 1, 1, 3],
      [null, 1, 3, 18],
      ["@typescript-eslint/no-floating-promises", 2, 2, 3],
    ]);
  });

  it("fails on a rule OXLINT_RULES does not map, a missing file, or a malformed report", () => {
    for (const code of ["eslint(no-console)", "constructor"]) {
      expect(() =>
        oxlintResultsFromReport(
          { diagnostics: [{ code, severity: "warning", filename: "src/a.ts" }] },
          "/repo"
        )
      ).toThrow(/does not map/);
    }
    expect(() =>
      oxlintResultsFromReport(
        { diagnostics: [{ severity: "warning", message: "Something new", filename: "src/a.ts" }] },
        "/repo"
      )
    ).toThrow(/without a rule/);
    expect(() =>
      oxlintResultsFromReport(
        {
          diagnostics: [
            { code: "typescript(no-floating-promises)", severity: "warning", filename: "" },
          ],
        },
        "/repo"
      )
    ).toThrow(/without a file/);
    expect(() =>
      oxlintResultsFromReport({ diagnostics: [{ severity: "error", message: "boom" }] }, "/repo")
    ).toThrow(/without a file/);
    expect(() => oxlintResultsFromReport({}, "/repo")).toThrow(/no diagnostics/);
    expect(() => oxlintResultsFromReport({ diagnostics: "" }, "/repo")).toThrow(/no diagnostics/);
    expect(() => oxlintResultsFromReport(null, "/repo")).toThrow(/no diagnostics/);
  });
});

describe("compareSrcFileSets", () => {
  const root = "/work/my repo";

  it("passes when both linters covered the same src files, however each spells them", () => {
    expect(
      compareSrcFileSets(
        ["/work/my repo/src/a.ts", "/work/my repo/src/b.tsx", "/work/my repo/electron/c.ts"],
        ["src/b.tsx", "src/a.ts"],
        root
      )
    ).toEqual({ onlyEslint: [], onlyOxlint: [] });
  });

  it("names the files on each side, sorted, when the sets differ at the same size", () => {
    expect(
      compareSrcFileSets(
        [
          "/work/my repo/src/a.ts",
          "/work/my repo/src/z/out/task.ts",
          "/work/my repo/src/out/task.tsx",
        ],
        ["src/a.ts", "src/c.ts", "src/b.d.ts"],
        root
      )
    ).toEqual({
      onlyEslint: ["src/out/task.tsx", "src/z/out/task.ts"],
      onlyOxlint: ["src/b.d.ts", "src/c.ts"],
    });
  });

  it("ignores files outside the typed rules' TypeScript scope", () => {
    expect(
      compareSrcFileSets(
        ["/work/my repo/src/a.ts", "/work/my repo/src/b.js"],
        ["src/a.ts", "src/c.vue"],
        root
      )
    ).toEqual({ onlyEslint: [], onlyOxlint: [] });
  });
});

describe("findMisplacedDirectives", () => {
  it("flags an unused eslint-disable naming a rule oxlint runs, and nothing else", () => {
    const results = [
      {
        filePath: "/repo/src/a.ts",
        messages: [
          {
            severity: 1,
            ruleId: null,
            line: 3,
            message:
              "Unused eslint-disable directive (no problems were reported from '@typescript-eslint/no-unsafe-type-assertion').",
          },
          {
            severity: 1,
            ruleId: null,
            line: 8,
            message:
              "Unused eslint-disable directive (no problems were reported from 'no-restricted-syntax').",
          },
          {
            severity: 1,
            ruleId: null,
            line: 12,
            message:
              "Unused eslint-disable directive (no problems were reported from '@typescript-eslint/no-floating-promises', '@typescript-eslint/no-unsafe-type-assertion', or 'no-console').",
          },
          {
            severity: 1,
            ruleId: "no-console",
            line: 9,
            message:
              "Unused eslint-disable directive (no problems were reported from '@typescript-eslint/no-floating-promises').",
          },
        ],
      },
    ];
    expect(findMisplacedDirectives(results)).toEqual([
      {
        filePath: "/repo/src/a.ts",
        line: 3,
        ruleId: "@typescript-eslint/no-unsafe-type-assertion",
      },
      { filePath: "/repo/src/a.ts", line: 12, ruleId: "@typescript-eslint/no-floating-promises" },
      {
        filePath: "/repo/src/a.ts",
        line: 12,
        ruleId: "@typescript-eslint/no-unsafe-type-assertion",
      },
    ]);
  });
});

// Runs the real oxlint and oxlint-tsgolint with the repo's .oxlintrc.json, so a
// config edit that drops an option or a directive form fails here, not in a
// ratchet run months later. The project lives outside the repo because oxlint
// skips gitignored paths such as .tmp/; the linked node_modules is how oxlint
// finds tsgolint.
describe("oxlint with .oxlintrc.json", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  let fixture;

  afterEach(() => {
    if (fixture) rmSync(fixture, { recursive: true, force: true });
    fixture = undefined;
  });

  it("reports the typed rules the way the ESLint config did, honouring only oxlint directives", () => {
    fixture = mkdtempSync(join(tmpdir(), "oxlint-ratchet-"));
    const tsgolintManifest = createRequire(import.meta.url).resolve("oxlint-tsgolint/package.json");
    symlinkSync(dirname(dirname(tsgolintManifest)), join(fixture, "node_modules"), "junction");
    copyFileSync(join(repoRoot, ".oxlintrc.json"), join(fixture, ".oxlintrc.json"));
    writeFileSync(
      join(fixture, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2022",
          module: "esnext",
          moduleResolution: "bundler",
          noEmit: true,
        },
        include: ["src"],
      })
    );
    mkdirSync(join(fixture, "src"));
    writeFileSync(
      join(fixture, "src", "safe.ts"),
      // Returns the promise, so only allowForKnownSafeCalls keeps line 6 quiet.
      "export function safeFireAndForget(promise: Promise<unknown>): Promise<unknown> {\n  return promise.catch(() => {});\n}\n"
    );
    writeFileSync(
      join(fixture, "src", "b.tsx"),
      "declare const u: unknown;\nexport const inTsx = u as string;\n"
    );
    writeFileSync(
      join(fixture, "src", "a.ts"),
      [
        'import { safeFireAndForget } from "./safe";',
        "declare function work(): Promise<void>;",
        "declare const u: unknown;",
        "work();",
        "void work();",
        "safeFireAndForget(work());",
        "export const flagged = u as string;",
        "// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture",
        "export const nextLine = u as string;",
        "export const sameLine = u as string; // oxlint-disable-line typescript/no-unsafe-type-assertion",
        "// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- ESLint's, not oxlint's",
        "export const eslintComment = u as string;",
        "/* oxlint-disable typescript/no-unsafe-type-assertion */",
        "export const inBlock = u as string;",
        "/* oxlint-enable typescript/no-unsafe-type-assertion */",
        "",
      ].join("\n")
    );

    const run = spawnSync(
      process.execPath,
      [
        resolveOxlintBin(),
        "--config",
        ".oxlintrc.json",
        "--type-aware",
        "--report-unused-disable-directives",
        "--format",
        "json",
        "src",
      ],
      { cwd: fixture, encoding: "utf8", timeout: 50_000 }
    );
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const found = oxlintResultsFromReport(JSON.parse(run.stdout), fixture).flatMap((file) =>
      file.messages.map(
        ({ ruleId, line }) => `${relative(fixture, file.filePath)}:${line} ${ruleId}`
      )
    );
    expect(found.sort()).toEqual([
      `${join("src", "a.ts")}:12 @typescript-eslint/no-unsafe-type-assertion`,
      `${join("src", "a.ts")}:4 @typescript-eslint/no-floating-promises`,
      `${join("src", "a.ts")}:7 @typescript-eslint/no-unsafe-type-assertion`,
      `${join("src", "b.tsx")}:2 @typescript-eslint/no-unsafe-type-assertion`,
    ]);
  }, 60_000);
});
