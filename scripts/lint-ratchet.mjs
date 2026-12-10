#!/usr/bin/env node

/**
 * ESLint Warning Ratchet
 *
 * Fails the build if ESLint warnings increase beyond the baseline.
 * This allows gradual reduction of warnings without introducing new ones.
 *
 * Two tiers of enforcement:
 *   - Total count: `baseline.count` — the canonical aggregate gate.
 *   - Per-rule: `baseline.byRule` — a `{ ruleId: count }` map that catches
 *     "warning-shifting" (fixing one rule while introducing another keeps the
 *     total flat). Any single rule's count increasing fails the build with the
 *     named rule and delta. A rule disappearing from live output while still in
 *     the baseline is a hard failure too — silencing a rule in config would
 *     otherwise drop the total and sneak past the count gate.
 *
 * Usage (through npm, which sets the heap ESLint needs):
 *   npm run lint:ratchet                            # check mode (CI)
 *   npm run lint:ratchet -- --update                # write current counts as new baseline
 *   npm run lint:ratchet -- --update --force        # bypass the shrinkage / disappeared guards
 *
 * Two linters feed it. ESLint runs untyped, with its options in
 * scripts/lint-ratchet-options.mjs. oxlint (`--type-aware`, through
 * oxlint-tsgolint) runs the type-aware rules in .oxlintrc.json, in seconds and
 * one process, where a typed program in every ESLint worker took minutes and
 * 15 GB. Its findings are counted under the ids ESLint gave those rules
 * (`typescript(x)` becomes `@typescript-eslint/x`), so the baseline carries over.
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { spawnSync } from "child_process";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { dirname, join, relative, resolve, sep } from "path";
import { TEST_FILE_PATTERN, TEST_FILE_SKIPPED_RULES } from "./lint-ratchet-options.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");
const BASELINE_FILE = join(ROOT, "scripts", "baselines", "eslint-warnings-baseline.json");
const UPDATE_SHRINKAGE_THRESHOLD = 0.1;

/**
 * Core shrinkage guard. Returns `{ blocked: true, message }` when the count
 * would drop by more than `threshold` (proportionally), else `{ blocked: false }`.
 * `force` bypasses the guard entirely. Used for both the total count and, in
 * --update mode, each individual rule's count.
 */
export function checkShrinkageGuard(
  priorCount,
  newCount,
  force,
  threshold = UPDATE_SHRINKAGE_THRESHOLD
) {
  if (force) return { blocked: false };

  if (priorCount > 0 && Number.isFinite(priorCount)) {
    const drop = (priorCount - newCount) / priorCount;
    if (drop > threshold) {
      return {
        blocked: true,
        message: `::error::refusing to update baseline — warning count would drop from ${priorCount} to ${newCount} (${(drop * 100).toFixed(1)}% shrinkage > ${(threshold * 100).toFixed(0)}% threshold).`,
      };
    }
  }

  return { blocked: false };
}

/**
 * Tally severity-1 (warning) messages per rule across the already-filtered
 * production results. Messages with a null `ruleId` (parse/syntax errors) are
 * always severity 2, so the `msg.ruleId` guard naturally excludes them.
 * Returns a `{ ruleId: count }` object with keys sorted for deterministic diffs.
 */
export function aggregateByRule(productionResults) {
  // Null-prototype object so a rule named "constructor"/"toString" can't collide
  // with an inherited member (the `?? 0` guard wouldn't fire on a real function).
  const tally = Object.create(null);
  for (const file of productionResults) {
    for (const msg of file.messages) {
      if (msg.severity === 1 && msg.ruleId) {
        tally[msg.ruleId] = (tally[msg.ruleId] ?? 0) + 1;
      }
    }
  }
  return Object.fromEntries(Object.entries(tally).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Compare a baseline `byRule` map against the live one. Pure — returns
 * structured findings; the caller formats and decides exit status.
 *   - disappeared: rules in the baseline absent from live output (hard failure;
 *     someone silenced the rule, masking the loss behind the flat total).
 *   - regressed: rules whose live count exceeds the baseline (the warning-shift).
 *   - newRules: rules present in live output but not the baseline (a new class
 *     of violation that wasn't previously tracked).
 */
export function checkByRule(baselineByRule, liveByRule) {
  const disappeared = [];
  const regressed = [];
  const newRules = [];

  for (const [rule, from] of Object.entries(baselineByRule)) {
    // Object.hasOwn (not `in` / direct lookup) so prototype members like
    // "toString" don't masquerade as present rules.
    if (!Object.hasOwn(liveByRule, rule)) {
      disappeared.push(rule);
      continue;
    }
    const to = liveByRule[rule];
    if (to > from) {
      regressed.push({ rule, from, to, delta: to - from });
    }
  }

  for (const [rule, to] of Object.entries(liveByRule)) {
    if (!Object.hasOwn(baselineByRule, rule)) {
      newRules.push({ rule, to });
    }
  }

  return { disappeared, regressed, newRules };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function severityOf(entry) {
  const level = Array.isArray(entry) ? entry[0] : entry;
  if (level === 2 || level === "error") return 2;
  if (level === 1 || level === "warn") return 1;
  return 0;
}

/**
 * Test files where the config itself makes one of TEST_FILE_SKIPPED_RULES an
 * error. Turning such a rule off there would hide an error, so any hit fails
 * the ratchet. `getConfig` resolves a file's config without the override.
 */
export async function findErrorLevelSkips(filePaths, getConfig) {
  const testFiles = filePaths.filter((filePath) => TEST_FILE_PATTERN.test(filePath));
  const configs = await Promise.all(testFiles.map((filePath) => getConfig(filePath)));
  return testFiles.flatMap((filePath, i) =>
    TEST_FILE_SKIPPED_RULES.filter((ruleId) => severityOf(configs[i]?.rules?.[ruleId]) === 2).map(
      (ruleId) => ({ filePath, ruleId })
    )
  );
}

// The rules .oxlintrc.json runs, by oxlint's diagnostic code, with the id
// ESLint gave each one so the baseline keys carry over. A code missing here
// fails the ratchet, so a rule added to oxlint is a deliberate change here too.
export const OXLINT_RULES = {
  "typescript(no-floating-promises)": "@typescript-eslint/no-floating-promises",
  "typescript(no-unsafe-type-assertion)": "@typescript-eslint/no-unsafe-type-assertion",
};

// 3.3 MB today, nearly all of it warnings on test files.
const OXLINT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
// Seconds in practice; a hung tsgolint must not hold a CI job to its limit.
const OXLINT_TIMEOUT_MS = 10 * 60 * 1000;

function repoRelative(root, filePath) {
  return relative(root, resolve(root, filePath)).split(sep).join("/");
}

/**
 * Turn oxlint's `-f json` report into ESLint-shaped results, so the counting
 * below treats both linters alike. An unused oxlint-disable or oxlint-enable
 * becomes a rule-less warning, the way ESLint counts an unused eslint-disable.
 */
export function oxlintResultsFromReport(report, root) {
  if (!isPlainObject(report) || !Array.isArray(report.diagnostics)) {
    throw new Error("oxlint report has no diagnostics array");
  }
  const byFile = new Map();
  for (const diagnostic of report.diagnostics) {
    let ruleId = null;
    if (diagnostic.code !== undefined) {
      if (!Object.hasOwn(OXLINT_RULES, diagnostic.code)) {
        throw new Error(
          `oxlint reported ${diagnostic.code}, which OXLINT_RULES in scripts/lint-ratchet.mjs does not map`
        );
      }
      ruleId = OXLINT_RULES[diagnostic.code];
    } else if (
      diagnostic.severity === "warning" &&
      !/^Unused oxlint-(disable|enable) directive/.test(diagnostic.message ?? "")
    ) {
      // A rule-less warning would count in the total but in no rule; only
      // the unused-directive ones are expected.
      const line = diagnostic.labels?.[0]?.span?.line;
      throw new Error(
        `oxlint reported a warning without a rule at ${diagnostic.filename}:${line}: ${diagnostic.message}`
      );
    }
    if (typeof diagnostic.filename !== "string" || diagnostic.filename === "") {
      throw new Error(`oxlint diagnostic without a file: ${diagnostic.message}`);
    }
    const filePath = resolve(root, diagnostic.filename);
    const span = diagnostic.labels?.[0]?.span;
    if (!byFile.has(filePath)) byFile.set(filePath, { filePath, messages: [] });
    byFile.get(filePath).messages.push({
      ruleId,
      severity: diagnostic.severity === "warning" ? 1 : 2,
      message: diagnostic.message,
      line: span?.line ?? 0,
      column: span?.column ?? 0,
    });
  }
  return [...byFile.values()];
}

/**
 * The TypeScript files under src/ (where .oxlintrc.json enables its rules)
 * that one linter covered and the other did not. oxlint walks src/ honouring
 * .gitignore and its own skips (`*.min.*`); ESLint honours its config's
 * ignores. A file only ESLint saw would lose the typed rules without moving
 * any count.
 */
export function compareSrcFileSets(eslintFilePaths, oxlintFilePaths, root) {
  const inSrc = (paths) =>
    new Set(
      paths
        .map((filePath) => repoRelative(root, filePath))
        .filter((p) => p.startsWith("src/") && /\.tsx?$/.test(p))
    );
  const eslintFiles = inSrc(eslintFilePaths);
  const oxlintFiles = inSrc(oxlintFilePaths);
  return {
    onlyEslint: [...eslintFiles].filter((p) => !oxlintFiles.has(p)).sort(),
    onlyOxlint: [...oxlintFiles].filter((p) => !eslintFiles.has(p)).sort(),
  };
}

/**
 * ESLint's unused-directive warnings that name a rule oxlint runs. ESLint has
 * the rule off and oxlint ignores eslint-disable comments, so the comment
 * suppresses nothing. ESLint lists several unused rules of one comment as
 * `'a' or 'b'`.
 */
export function findMisplacedDirectives(eslintResults) {
  const found = [];
  for (const file of eslintResults) {
    for (const msg of file.messages) {
      if (msg.ruleId) continue;
      const match = /^Unused eslint-disable directive \(no problems were reported from (.+)\)/.exec(
        msg.message ?? ""
      );
      if (!match) continue;
      for (const [, ruleId] of match[1].matchAll(/'([^']+)'/g)) {
        if (Object.values(OXLINT_RULES).includes(ruleId)) {
          found.push({ filePath: file.filePath, line: msg.line, ruleId });
        }
      }
    }
  }
  return found;
}

/** oxlint's Node entry point, run through `process.execPath`: no shell, on any OS. */
export function resolveOxlintBin() {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve("oxlint/package.json");
  const { bin } = JSON.parse(readFileSync(manifestPath, "utf8"));
  return join(dirname(manifestPath), typeof bin === "string" ? bin : bin.oxlint);
}

function oxlint(args) {
  const run = spawnSync(
    process.execPath,
    [resolveOxlintBin(), "--config", ".oxlintrc.json", ...args, "src"],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: OXLINT_MAX_OUTPUT_BYTES,
      timeout: OXLINT_TIMEOUT_MS,
    }
  );
  if (run.error) {
    throw new Error(`oxlint ${args.join(" ")} failed: ${run.error.message}`);
  }
  return run;
}

/**
 * Runs the type-aware rules. .oxlintrc.json enables rules on src/ only, so
 * nothing else is walked. Returns ESLint-shaped results and every file linted.
 */
function runOxlint() {
  const run = oxlint(["--type-aware", "--report-unused-disable-directives", "--format", "json"]);
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    throw new Error(
      `oxlint exited ${run.status ?? run.signal} without a JSON report:\n${run.stderr}\n${run.stdout.slice(0, 2000)}`
    );
  }
  const results = oxlintResultsFromReport(report, ROOT);
  // oxlint exits 1 when it reports an error, which the error gate below
  // fails on with the rest; any other non-zero exit is oxlint itself failing.
  const hasError = results.some((file) => file.messages.some((msg) => msg.severity === 2));
  if (run.status !== 0 && !(run.status === 1 && hasError)) {
    throw new Error(`oxlint exited ${run.status ?? run.signal}:\n${run.stderr}`);
  }
  const expectedRules = Object.keys(OXLINT_RULES).length;
  if (report.number_of_rules !== expectedRules) {
    throw new Error(
      `oxlint ran ${report.number_of_rules} rules where OXLINT_RULES maps ${expectedRules}; .oxlintrc.json and scripts/lint-ratchet.mjs disagree`
    );
  }

  const listed = oxlint(["--debug", "files"]);
  if (listed.status !== 0) {
    throw new Error(
      `oxlint --debug files exited ${listed.status ?? listed.signal}:\n${listed.stderr}`
    );
  }
  const files = listed.stdout.split(/\r?\n/).filter(Boolean);
  if (files.length === 0 || files.length !== report.number_of_files) {
    throw new Error(
      `oxlint linted ${report.number_of_files} files but listed ${files.length}; check .oxlintrc.json`
    );
  }
  return { results, files: files.map((file) => resolve(ROOT, file)) };
}

async function main() {
  const isUpdate = process.argv.includes("--update");
  const force = process.argv.includes("--force");

  const { ESLint } = await import("eslint");
  const eslint = await ESLint.fromOptionsModule(
    new URL("./lint-ratchet-options.mjs", import.meta.url)
  );
  // oxlint first, so its process has exited before ESLint's workers start.
  const { results: oxlintResults, files: oxlintFiles } = runOxlint();
  const eslintResults = await eslint.lintFiles(["."]);
  const results = [...eslintResults, ...oxlintResults];

  const { onlyEslint, onlyOxlint } = compareSrcFileSets(
    eslintResults.map((file) => file.filePath),
    oxlintFiles,
    ROOT
  );
  if (onlyEslint.length > 0 || onlyOxlint.length > 0) {
    for (const [linter, paths] of [
      ["ESLint", onlyEslint],
      ["oxlint", onlyOxlint],
    ]) {
      if (paths.length === 0) continue;
      console.error(
        `::error::${paths.length} file(s) under src/ only ${linter} linted, e.g. ${paths.slice(0, 5).join(", ")}`
      );
    }
    console.error(
      "   ESLint and oxlint must cover the same src/ files, or the type-aware rules silently skip some. Align eslint.config.js ignores with .gitignore and .oxlintrc.json."
    );
    process.exit(1);
  }

  const baseConfig = new ESLint({ cwd: ROOT });
  const errorLevelSkips = await findErrorLevelSkips(
    eslintResults.map((file) => file.filePath),
    (filePath) => baseConfig.calculateConfigForFile(filePath)
  );
  if (errorLevelSkips.length > 0) {
    for (const { filePath, ruleId } of errorLevelSkips) {
      console.error(
        `::error::rule "${ruleId}" is an error in ${filePath}, but the ratchet turns it off on test files. Remove it from TEST_FILE_SKIPPED_RULES in scripts/lint-ratchet-options.mjs.`
      );
    }
    process.exit(1);
  }

  // Warnings: exclude test files. Errors: count every file — the ratchet is
  // the only ESLint gate in CI (`npm run check` calls `lint:ratchet`), so
  // test-file errors must still block the build.
  const productionResults = results.filter((file) => !TEST_FILE_PATTERN.test(file.filePath));

  // `warningCount` counts every severity-1 message; `byRule` (below) only counts
  // those with a non-null ruleId. The difference is unused disable directives
  // (ESLint's and oxlint's), which have no rule. `count` is the canonical total.
  const warningCount = productionResults.reduce((sum, file) => {
    return sum + file.messages.filter((msg) => msg.severity === 1).length;
  }, 0);

  const errorCount = results.reduce((sum, file) => {
    return sum + file.messages.filter((msg) => msg.severity === 2).length;
  }, 0);

  const byRule = aggregateByRule(productionResults);

  console.log(`📊 Current lint warnings (ESLint + oxlint): ${warningCount}`);

  // Fails on test files too, where the unused-directive warning itself would
  // be discarded: the comment suppresses nothing wherever it is.
  const misplaced = findMisplacedDirectives(eslintResults);
  for (const { filePath, line, ruleId } of misplaced) {
    console.error(
      `::error::${filePath}:${line} disables "${ruleId}" with eslint-disable, but oxlint runs that rule and ignores eslint-disable. Change that comment's eslint- prefix to oxlint- and name the rule ${ruleId.replace("@typescript-eslint/", "typescript/")} (see .oxlintrc.json).`
    );
  }

  // Always fail if there are errors
  if (errorCount > 0) {
    console.error(`❌ Lint errors detected: ${errorCount}`);
    const located = results.flatMap((file) =>
      file.messages
        .filter((msg) => msg.severity === 2)
        .map((msg) => `${file.filePath}:${msg.line} ${msg.ruleId ?? ""} ${msg.message}`)
    );
    for (const entry of located.slice(0, 50)) console.error(`   ${entry}`);
    console.error("   Fix all errors before proceeding");
    process.exit(1);
  }
  if (misplaced.length > 0) process.exit(1);

  // Update mode: save current counts as new baseline
  if (isUpdate) {
    // Total shrinkage guard: if the warning count drops by more than the
    // threshold compared to the prior baseline, refuse to update. This prevents
    // a config bug (e.g. .eslintignore expansion, file-pattern narrowing) from
    // silently locking in undercounting as the new baseline.
    if (existsSync(BASELINE_FILE) && !force) {
      let prior = null;
      try {
        prior = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
      } catch {
        // Unparseable prior baseline — let the update proceed; the previous
        // baseline is unusable anyway.
      }

      const priorCount =
        prior && typeof prior.count === "number" && Number.isFinite(prior.count) ? prior.count : 0;

      const totalGuard = checkShrinkageGuard(priorCount, warningCount, force);
      if (totalGuard.blocked) {
        console.error(totalGuard.message);
        console.error(
          "   This usually means ESLint coverage shrank (config change, .eslintignore expansion, or file-pattern narrowing)."
        );
        console.error("   If the shrinkage is intentional, re-run with --force.");
        process.exit(1);
      }

      // Per-rule guards: a rule disappearing entirely, or shrinking by more than
      // the threshold, is treated the same as the total — refuse the update so
      // an accidental config change can't bake in a coverage loss. --force is
      // the deliberate escape hatch (it skips this whole block).
      if (prior && isPlainObject(prior.byRule)) {
        const disappeared = [];
        const shrunk = [];
        for (const [rule, priorRuleCount] of Object.entries(prior.byRule)) {
          if (!Object.hasOwn(byRule, rule)) {
            disappeared.push({ rule, from: priorRuleCount });
            continue;
          }
          const liveRuleCount = byRule[rule];
          const guard = checkShrinkageGuard(priorRuleCount, liveRuleCount, force);
          if (guard.blocked) {
            shrunk.push({ rule, from: priorRuleCount, to: liveRuleCount });
          }
        }

        if (disappeared.length > 0 || shrunk.length > 0) {
          for (const { rule, from } of disappeared) {
            console.error(
              `::error::refusing to update baseline — rule "${rule}" disappeared from live output (baseline: ${from}). A silenced or removed rule must not be dropped silently.`
            );
          }
          for (const { rule, from, to } of shrunk) {
            const drop = (((from - to) / from) * 100).toFixed(1);
            console.error(
              `::error::refusing to update baseline — rule "${rule}" would drop from ${from} to ${to} (${drop}% shrinkage > ${(UPDATE_SHRINKAGE_THRESHOLD * 100).toFixed(0)}% threshold).`
            );
          }
          console.error(
            "   This usually means ESLint coverage shrank (a rule was disabled, or file patterns narrowed)."
          );
          console.error("   If the shrinkage is intentional, re-run with --force.");
          process.exit(1);
        }
      }
    }

    const baseline = { count: warningCount, byRule, updatedAt: new Date().toISOString() };
    writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + "\n");
    console.log(
      `✅ Baseline updated: ${warningCount} warnings across ${Object.keys(byRule).length} rules`
    );
    return;
  }

  // Check mode: compare against baseline
  if (!existsSync(BASELINE_FILE)) {
    console.error(`❌ Baseline file not found: ${BASELINE_FILE}`);
    console.error(`   Run: npm run lint:ratchet -- --update`);
    process.exit(1);
  }

  let baseline;
  try {
    baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf-8"));
  } catch (error) {
    console.error(`❌ Failed to parse baseline file: ${BASELINE_FILE}`);
    console.error(`   Error: ${error.message}`);
    process.exit(1);
  }

  // Validate baseline structure
  if (typeof baseline.count !== "number" || baseline.count < 0) {
    console.error(`❌ Invalid baseline: count must be a non-negative number`);
    console.error(`   Found: ${JSON.stringify(baseline.count)}`);
    process.exit(1);
  }

  const baselineCount = baseline.count;
  const diff = warningCount - baselineCount;

  let failed = false;

  if (diff > 0) {
    console.error(`❌ ESLint warnings increased by ${diff} (baseline: ${baselineCount})`);
    console.error(`   Fix the new warnings or run: npm run lint:ratchet -- --update`);
    failed = true;
  } else if (diff < 0) {
    console.log(`🎉 ESLint warnings decreased by ${Math.abs(diff)}! (baseline: ${baselineCount})`);
    console.log(`   Update baseline: npm run lint:ratchet -- --update`);
  } else {
    console.log(`✅ No new warnings introduced (baseline: ${baselineCount})`);
  }

  // Per-rule check: catches warning-shifting that the flat total can't see.
  if (isPlainObject(baseline.byRule)) {
    const { disappeared, regressed, newRules } = checkByRule(baseline.byRule, byRule);

    if (disappeared.length > 0 || regressed.length > 0 || newRules.length > 0) {
      for (const { rule, from, to, delta } of regressed) {
        console.error(
          `::error::rule "${rule}" increased by ${delta} (baseline: ${from}, live: ${to})`
        );
      }
      for (const { rule, to } of newRules) {
        console.error(
          `::error::new rule "${rule}" introduced ${to} warning(s) not present in the baseline`
        );
      }
      for (const rule of disappeared) {
        console.error(
          `::error::rule "${rule}" disappeared from live output (baseline: ${baseline.byRule[rule]}). A silenced or removed rule must not drop silently — restore it or run: npm run lint:ratchet -- --update`
        );
      }
      console.error(
        `   Per-rule ratchet failed. Fix the regressing rule(s) or run: npm run lint:ratchet -- --update`
      );
      failed = true;
    }
  } else {
    console.warn(
      `⚠️  Baseline has no per-rule data. Run: npm run lint:ratchet -- --update to enable per-rule tracking.`
    );
  }

  if (failed) {
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1] && process.argv[1] === __filename;
if (invokedDirectly) {
  main().catch((error) => {
    console.error("❌ ESLint failed:", error);
    process.exit(1);
  });
}
