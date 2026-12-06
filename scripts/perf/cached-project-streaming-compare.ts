import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  headlineMetrics,
  RESULT_SCHEMA,
  spread,
  type CachedStreamingResult,
  type SpreadSummary,
} from "../../e2e/helpers/cachedProjectStreaming";

// Reads cached-project-streaming results (e2e/perf/cached-project-streaming-perf.spec.ts).
//
//   npm run perf cached-project-streaming-compare -- <runs...>
//     A-vs-A noise: every headline metric's spread across the windows (and,
//     for switch percentiles, the runs) of one build, and whether that spread
//     can resolve a 2x change.
//   npm run perf cached-project-streaming-compare -- --before <runs...> --after <runs...>
//     Medians side by side, the ratio, and whether the two ranges overlap.
//
// A run is a result .json or a directory of them. Results are grouped by
// workload (tier, agent or plain streams and their counts, window length,
// machine) and never pooled across one. A run whose apparatus checks failed is refused, not
// counted: a view that stopped receiving output reads as a cheap one.

type Loaded = Omit<CachedStreamingResult, "schema"> & {
  schema: number;
  valid?: boolean;
  machine?: { cpu?: string | null; cores?: number; memoryGb?: number };
};

function load(target: string): Array<{ file: string; result: Loaded }> {
  const files = statSync(target).isDirectory()
    ? readdirSync(target)
        .filter((name) => name.endsWith(".json"))
        .map((name) => path.join(target, name))
    : [target];
  return files.map((file) => ({ file, result: JSON.parse(readFileSync(file, "utf8")) as Loaded }));
}

export function workloadKey(result: Loaded): string {
  const c = result.config;
  const m = result.machine;
  const parts = [
    `${c.rate.name} (${c.rate.framesPerSec} fps x ${c.rate.linesPerFrame})`,
    // Results from before the plain workload existed are agent runs.
    `${c.cachedProjects} cached x ${c.agentsPerProject} ${c.workload === "plain" ? "plain terminals" : "agents"}`,
    `${String(c.windows ?? "?")} x ${c.windowMs} ms windows`,
    `soak ${String(c.soakMinutes ?? 0)} min`,
    `${String(c.switchReps ?? "?")} warm reps / ${String(c.coldSwitches ?? "?")} cold`,
    `${c.headed ? "headed" : "headless"} ${JSON.stringify(c.windowSize ?? null)}`,
    `webgl ${String(c.webglActiveOnVisibleAgent ?? "?")}`,
    `${m?.cpu ?? "unknown cpu"} ${m?.cores ?? "?"} cores ${m?.memoryGb ?? "?"} GB`,
  ];
  return parts.join(" · ");
}

interface Group {
  heads: Set<string>;
  metrics: Record<string, number[]>;
}

function group(targets: string[]): Map<string, Group> {
  const groups = new Map<string, Group>();
  const refused: string[] = [];
  const loaded = targets.flatMap(load);
  if (loaded.length === 0) throw new Error(`no results in ${targets.join(", ")}`);
  for (const { file, result } of loaded) {
    if (result.schema !== RESULT_SCHEMA) {
      throw new Error(
        `${file} is result schema ${result.schema}; this compare reads ${RESULT_SCHEMA}`
      );
    }
    // The producer sets `valid` from its own integrity checks and whether it
    // expected cached ingress; anything but an explicit true is refused.
    if (result.valid !== true) {
      refused.push(file);
      continue;
    }
    const key = workloadKey(result);
    const g = groups.get(key) ?? { heads: new Set<string>(), metrics: {} };
    if (!result.gitHead) throw new Error(`${file} records no build (gitHead)`);
    g.heads.add(result.gitHead);
    for (const [metric, values] of Object.entries(
      headlineMetrics(result as CachedStreamingResult)
    )) {
      (g.metrics[metric] ??= []).push(...values);
    }
    groups.set(key, g);
  }
  if (refused.length > 0) {
    throw new Error(
      `runs whose apparatus checks failed (see their "integrity"):\n  ${refused.join("\n  ")}`
    );
  }
  // One side of a comparison, or one A-vs-A set, is one build, across every
  // workload it holds.
  const heads = new Set([...groups.values()].flatMap((g) => [...g.heads]));
  if (heads.size > 1) {
    throw new Error(`these runs come from different builds: ${[...heads].join(", ")}`);
  }
  // ...and one delivery: the #18365 and #18369 rollbacks on the same build are
  // treatments, never noise. Results from before a switch existed ran the
  // delivery it rolls back to.
  const rollbacks = new Set(
    loaded.map(
      ({ result }) =>
        `plain:${result.config.plainDeliveryRollback !== false} agent:${result.config.agentDeliveryRollback !== false}`
    )
  );
  if (rollbacks.size > 1) {
    throw new Error(
      "these runs mix a delivery rollback with the default; compare them as --before and --after"
    );
  }
  return groups;
}

const fmt = (v: number | null, digits = 1) => (v === null ? "-" : v.toFixed(digits));

function noiseRow(key: string, s: SpreadSummary): string {
  return `${key.padEnd(48)} n=${String(s.n).padStart(3)}  median ${fmt(s.median).padStart(9)}  range ${fmt(s.min)}..${fmt(s.max)}  iqr ${fmt(s.iqr)}  max/min ${fmt(s.maxOverMin, 2)}  ${s.resolution}`;
}

export function compareRow(key: string, before: SpreadSummary, after: SpreadSummary): string {
  const head = `${key.padEnd(48)} ${fmt(before.median).padStart(9)} → ${fmt(after.median).padStart(9)}`;
  if (before.median === null || after.median === null) return `${head}  insufficient`;
  // A ratio of a series that touches zero or changes sign says nothing.
  const change =
    before.min! > 0 && after.min! > 0
      ? `×${fmt(after.median / before.median, 2)}`
      : `Δ${after.median - before.median >= 0 ? "+" : ""}${fmt(after.median - before.median)}`;
  const separated = after.max! < before.min! || after.min! > before.max!;
  return `${head}  ${change}  ${separated ? "ranges separate" : "ranges overlap"}  (before ${before.resolution})`;
}

const USAGE =
  "usage: npm run perf cached-project-streaming-compare -- <runs...>\n" +
  "       npm run perf cached-project-streaming-compare -- --before <runs...> --after <runs...>";

export function parseArms(
  argv: string[]
): { runs: string[] } | { before: string[]; after: string[] } {
  const flags = argv.filter((a) => a.startsWith("--"));
  if (flags.length === 0) {
    if (argv.length === 0) throw new Error(USAGE);
    return { runs: argv };
  }
  const beforeAt = argv.indexOf("--before");
  const afterAt = argv.indexOf("--after");
  if (flags.length !== 2 || beforeAt < 0 || afterAt < 0 || Math.min(beforeAt, afterAt) !== 0) {
    throw new Error(USAGE);
  }
  const [first, second] = beforeAt < afterAt ? [beforeAt, afterAt] : [afterAt, beforeAt];
  const firstArm = argv.slice(first + 1, second);
  const secondArm = argv.slice(second + 1);
  const [before, after] = beforeAt < afterAt ? [firstArm, secondArm] : [secondArm, firstArm];
  if (before.length === 0 || after.length === 0) throw new Error(USAGE);
  return { before, after };
}

export function main(argv: string[]): number {
  try {
    const arms = parseArms(argv);
    if ("runs" in arms) {
      for (const [key, g] of group(arms.runs)) {
        console.log(`\n── A-vs-A spread, ${key} ──`);
        for (const metric of Object.keys(g.metrics).sort())
          console.log(noiseRow(metric, spread(g.metrics[metric]!)));
      }
      return 0;
    }
    const before = group(arms.before);
    const after = group(arms.after);
    const shared = [...before.keys()].filter((key) => after.has(key));
    for (const key of [...before.keys(), ...after.keys()].filter((k) => !shared.includes(k))) {
      console.error(`no matching workload on the other side: ${key}`);
    }
    if (shared.length === 0) throw new Error("the two sides share no workload to compare");
    for (const key of shared) {
      const b = before.get(key)!.metrics;
      const a = after.get(key)!.metrics;
      console.log(`\n── before → after, ${key} ──`);
      for (const metric of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
        console.log(compareRow(metric, spread(b[metric] ?? []), spread(a[metric] ?? [])));
      }
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
