/**
 * GPU memory harness runner (#18370) — boots the built app with GPU and WebGL
 * on, in a background window that is never focused, opens one visible project
 * and N cached ones with grid terminals, and reports the GPU process's
 * physical footprint and IOSurface memory at fixed offsets after the last
 * switch, then after the cached views are destroyed. The measurement lives in
 * `electron/services/gpuMemoryHarness.ts`; this file launches, repeats and
 * aggregates.
 *
 * Not a Playwright spec, for the reason `run-freeze-harness.mjs` gives:
 * Playwright's focus emulation keeps every view visible, so a cached view
 * never releases what this harness measures.
 *
 * On demand only. macOS only: it reads `footprint` and `vmmap`.
 *
 * Usage (after `npm run build`):
 *   npm run test:gpu-memory-harness -- --cached=4 --terminals=4 --runs=3 --json=out.json
 *
 *   --cached=N           projects left cached behind the active one, 0-4 (default 4)
 *   --terminals=N        grid terminals in every project, 0-12 (default 4)
 *   --size=WxH           window content size in DIPs (default 1600x1000)
 *   --scale=N            force the device scale factor (default: the display's own)
 *   --dwell=S,S,...      seconds after the last switch to sample (default 5,35,95)
 *   --evict              destroy the cached views after the last dwell and sample again
 *   --memory-infra       add a Chromium MemoryInfra dump to every sample after boot
 *   --chromium-arg=ARG   pass a Chromium switch through, e.g. --chromium-arg=--enable-logging (repeatable);
 *                        --enable-features is not one: the app sets its own and Chromium keeps the last
 *   --trace-dir=PATH     keep the raw MemoryInfra traces there
 *   --readings=N         footprint readings per sample, median reported (default 3)
 *   --runs=N             fresh-process repetitions (default 1)
 *   --label=NAME         cell name prefix in the report
 *   --json=PATH          write every run and the summary to PATH
 *
 * Leave the machine alone while it runs: other GPU clients share the window
 * server, though not this GPU process.
 */

import { spawnSync } from "child_process";
import { writeFile } from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import {
  assertBuildArtifacts,
  boundedTail,
  exitAfterFlush,
  launchHarnessRun,
  parsePositiveInt,
} from "./run-freeze-harness.mjs";
import { reapProcessGroup, sanitizeEnv, stats } from "./run-idle-harness.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..");

const TAG = "GPU-MEMORY-RUNNER";
const LOG_PREFIX = "[GPU-MEMORY-HARNESS]";
const RESULT_PREFIX = `${LOG_PREFIX} RESULT `;
const COMPLETE_MARKER = `${LOG_PREFIX} COMPLETE`;
const FAILURE_MARKER = `${LOG_PREFIX} FAILED`;

/** Must match `GPU_MEMORY_HARNESS_CONFIG_ENV`. */
export const CONFIG_ENV = "DAINTREE_GPU_MEMORY_HARNESS_CONFIG";

export const HARNESS_ARGS = [
  "--daintree-gpu-memory-harness",
  "--daintree-e2e-skip-first-run-dialogs",
];

const DEFAULTS = {
  cached: 4,
  terminals: 4,
  width: 1600,
  height: 1000,
  scale: null,
  dwell: [5, 35, 95],
  evict: false,
  memoryInfra: false,
  readings: 3,
  runs: 1,
  label: null,
  json: null,
  traceDir: null,
  chromiumArgs: [],
};
const MAX_CACHED = 4;
const MAX_TERMINALS = 12;
const EVICT_SETTLE_MS = 15_000;
/** Boot, fixture setup, eviction and teardown on top of the dwell. */
const OVERHEAD_TIMEOUT_MS = 300_000;
const MAX_DUMP_CHARS = 64_000;

/** Parse argv into options, or return the problems. Unknown flags are errors. */
export function parseArgs(argv) {
  const options = { ...DEFAULTS, dwell: [...DEFAULTS.dwell], chromiumArgs: [] };
  const errors = [];
  const count = (flag, value, max) => {
    if (value === "0") return 0;
    const parsed = parsePositiveInt(value, null, max);
    if (parsed === null) errors.push(`${flag} needs a whole number from 0 to ${max}`);
    return parsed;
  };
  for (const arg of argv) {
    const [flag, value] = arg.split(/=(.*)/s, 2);
    switch (flag) {
      case "--cached":
        options.cached = count(flag, value, MAX_CACHED) ?? options.cached;
        break;
      case "--terminals":
        options.terminals = count(flag, value, MAX_TERMINALS) ?? options.terminals;
        break;
      case "--size": {
        const match = /^(\d+)x(\d+)$/.exec(value ?? "");
        if (!match) errors.push("--size needs WIDTHxHEIGHT");
        else {
          options.width = Number(match[1]);
          options.height = Number(match[2]);
        }
        break;
      }
      case "--scale": {
        const scale = Number(value);
        if (!(scale >= 1 && scale <= 3)) errors.push("--scale needs a number from 1 to 3");
        else options.scale = scale;
        break;
      }
      case "--dwell": {
        const list = String(value ?? "")
          .split(",")
          .map((part) => parsePositiveInt(part, null, 1_800));
        const ascending = list.every((s, i) => s !== null && (i === 0 || s > list[i - 1]));
        if (list.length === 0 || !ascending) {
          errors.push("--dwell needs ascending whole seconds, e.g. 5,35,95");
        } else options.dwell = list;
        break;
      }
      case "--evict":
      case "--memory-infra":
        // Presence-only: `--evict=false` must not quietly mean "evict".
        if (value !== undefined) errors.push(`${flag} takes no value`);
        else options[flag === "--evict" ? "evict" : "memoryInfra"] = true;
        break;
      case "--readings":
        options.readings = parsePositiveInt(value, null, 15) ?? options.readings;
        if (parsePositiveInt(value, null, 15) === null) errors.push("--readings needs 1-15");
        break;
      case "--runs":
        options.runs = parsePositiveInt(value, null, 100) ?? options.runs;
        if (parsePositiveInt(value, null, 100) === null) errors.push("--runs needs 1-100");
        break;
      case "--label":
        // The label is printed inside the app's log lines the runner parses.
        if (!value || !/^[\w.-]+$/.test(value))
          errors.push("--label needs a name of [A-Za-z0-9_.-]");
        else options.label = value;
        break;
      case "--chromium-arg":
        if (!value || !/^--\w/.test(value)) errors.push("--chromium-arg needs a --switch");
        // A bare `--` ends the switches ahead of the harness's own profile
        // directory, and these two would measure something else.
        else if (/^--(user-data-dir|disable-gpu)(=|$)/.test(value)) {
          errors.push(`--chromium-arg ${value} would change what the harness measures`);
        } else options.chromiumArgs.push(value);
        break;
      case "--trace-dir":
        if (!value) errors.push("--trace-dir needs a path");
        else options.traceDir = path.resolve(value);
        break;
      case "--json":
        if (!value) errors.push("--json needs a path");
        else options.json = path.resolve(value);
        break;
      default:
        errors.push(`unknown argument ${arg}`);
    }
  }
  if (options.evict && options.cached === 0) errors.push("--evict needs at least one cached view");
  // A sample takes about a second per reading plus probes, vmmap and a trace;
  // the next one has to fit after it or the app fails it as late.
  const minGap = options.readings + (options.memoryInfra ? 10 : 3);
  if (options.dwell.some((s, i) => i > 0 && s - options.dwell[i - 1] < minGap)) {
    errors.push(`--dwell samples need at least ${minGap}s between them at these settings`);
  }
  return errors.length > 0 ? { errors } : { options };
}

export function cellName(options) {
  const base =
    `k${options.cached}-t${options.terminals}-${options.width}x${options.height}` +
    `-dpr${options.scale ?? "native"}`;
  return options.label ? `${options.label}-${base}` : base;
}

/** The app-side config for one cell. See `GpuMemoryHarnessConfig`. */
export function cellConfig(options) {
  return {
    cell: cellName(options),
    cachedViews: options.cached,
    terminalsPerProject: options.terminals,
    contentWidth: options.width,
    contentHeight: options.height,
    dwellMs: options.dwell.map((s) => s * 1000),
    evict: options.evict,
    evictSettleMs: EVICT_SETTLE_MS,
    readings: options.readings,
    memoryInfra: options.memoryInfra,
    traceDir: options.traceDir,
  };
}

export function harnessArgs(options) {
  const args = [...HARNESS_ARGS, ...options.chromiumArgs];
  if (options.scale !== null) args.push(`--force-device-scale-factor=${options.scale}`);
  return args;
}

export function extractResult(output) {
  const text = String(output ?? "");
  const start = text.lastIndexOf(RESULT_PREFIX);
  if (start < 0) return null;
  const end = text.indexOf("\n", start);
  try {
    return JSON.parse(text.slice(start + RESULT_PREFIX.length, end < 0 ? undefined : end));
  } catch {
    return null;
  }
}

/** Why a run does not count, or null when it does. Numbers never make a run invalid. */
export function judgeRun({ code, signal, output, timedOut }, result) {
  if (timedOut) return "timed out";
  if (!result) return "no RESULT line";
  if (!result.valid) return (result.failures ?? []).join("; ") || "fixture did not materialise";
  if (String(output).includes(FAILURE_MARKER)) return "harness reported a failure";
  if (code !== 0) return `exited with code ${code} (signal ${signal})`;
  if (!String(output).includes(COMPLETE_MARKER)) return "no COMPLETE marker";
  return null;
}

/** Per sample label, the GPU figures of every valid run, as min/median/max. */
export function summariseRuns(results) {
  const byLabel = new Map();
  for (const result of results) {
    for (const sample of result.samples ?? []) {
      const entry = byLabel.get(sample.label) ?? {
        footprintMb: [],
        iosurfaceDirtyMb: [],
        iosurfaceRegions: [],
        vmmapIOSurfaceResidentMb: [],
      };
      entry.footprintMb.push(sample.gpu?.footprintMb);
      entry.iosurfaceDirtyMb.push(sample.gpu?.iosurfaceDirtyMb);
      entry.iosurfaceRegions.push(sample.gpu?.iosurfaceRegions);
      entry.vmmapIOSurfaceResidentMb.push(sample.gpu?.vmmap?.IOSurface?.residentMb);
      byLabel.set(sample.label, entry);
    }
  }
  return Object.fromEntries(
    [...byLabel].map(([label, entry]) => [
      label,
      Object.fromEntries(Object.entries(entry).map(([key, values]) => [key, stats(values)])),
    ])
  );
}

function gitRevision() {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.errors) throw new Error(parsed.errors.join("; "));
  const options = parsed.options;
  if (process.platform !== "darwin") {
    throw new Error("the GPU memory harness reads footprint and vmmap and runs on macOS only");
  }
  await assertBuildArtifacts();

  const config = cellConfig(options);
  const report = {
    schema: 1,
    createdAt: new Date().toISOString(),
    revision: gitRevision(),
    cell: config.cell,
    config,
    args: harnessArgs(options),
    runs: [],
    summary: null,
  };
  const timeoutMs = options.dwell[options.dwell.length - 1] * 1000 + OVERHEAD_TIMEOUT_MS;
  const baseEnv = sanitizeEnv(process.env);
  let invalidRuns = 0;

  try {
    for (let run = 1; run <= options.runs; run++) {
      const outcome = await launchHarnessRun({
        runIndex: run,
        runCount: options.runs,
        timeoutMs,
        harnessArgs: harnessArgs(options),
        baseEnv,
        extraEnv: { [CONFIG_ENV]: JSON.stringify(config) },
        tag: TAG,
        shouldEcho: (text) => text.includes(LOG_PREFIX) && !text.includes(RESULT_PREFIX),
        userDataPrefix: "daintree-gpu-harness-run-",
      });
      reapProcessGroup(outcome.pid);
      const result = extractResult(outcome.output);
      const invalid = judgeRun(outcome, result);
      report.runs.push(invalid ? { invalid, result } : result);
      if (invalid) {
        invalidRuns++;
        console.error(`[${TAG}] ${config.cell} run ${run}/${options.runs}: INVALID — ${invalid}`);
        if (!result) {
          console.error(
            boundedTail(String(outcome.output).trimEnd(), MAX_DUMP_CHARS) || "(no output)"
          );
        }
      }
    }
    const valid = report.runs.filter((run) => !run.invalid);
    report.summary = valid.length > 0 ? summariseRuns(valid) : null;
    for (const [label, figures] of Object.entries(report.summary ?? {})) {
      console.log(
        `[${TAG}] ${config.cell} ${label}: gpu ${JSON.stringify(figures.footprintMb)} MB, ` +
          `IOSurface dirty ${JSON.stringify(figures.iosurfaceDirtyMb)} MB`
      );
    }
  } finally {
    if (options.json) {
      await writeFile(options.json, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`[${TAG}] wrote ${options.json}`);
    }
  }

  if (invalidRuns > 0) throw new Error(`${invalidRuns} run(s) did not produce a valid measurement`);
  console.log(`[${TAG}] done`);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then(() => exitAfterFlush(0))
    .catch((error) => {
      console.error(`[${TAG}] FAILED:`, error instanceof Error ? error.message : String(error));
      exitAfterFlush(1);
    });
}
