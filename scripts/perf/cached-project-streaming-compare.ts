import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  headlineMetrics,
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
// workload (tier, project and agent counts, window length, machine) and never
// pooled across one. A run whose apparatus checks failed is refused, not
// counted: a view that stopped receiving output reads as a cheap one.

type Loaded = CachedStreamingResult & {
  valid?: boolean;
  integrity?: Record<string, boolean>;
  machine?: { cpu?: string | null; cores?: number };
};

function load(target: string): Array<{ file: string; result: Loaded }> {
  const files = statSync(target).isDirectory()
    ? readdirSync(target)
        .filter((name) => name.endsWith(".json"))
        .map((name) => path.join(target, name))
    : [target];
  return files.map((file) => ({ file, result: JSON.parse(readFileSync(file, "utf8")) as Loaded }));
}

function isValid(result: Loaded): boolean {
  if (typeof result.valid === "boolean") return result.valid;
  return !!result.integrity && Object.values(result.integrity).every(Boolean);
}

export function workloadKey(result: Loaded): string {
  const { rate, cachedProjects, agentsPerProject, windowMs } = result.config;
  const machine = `${result.machine?.cpu ?? "unknown cpu"}/${result.machine?.cores ?? "?"}`;
  return `${rate.name} (${rate.framesPerSec} fps x ${rate.linesPerFrame}) · ${cachedProjects} cached x ${agentsPerProject} agents · ${windowMs} ms windows · ${machine}`;
}

interface Group {
  heads: Set<string>;
  metrics: Record<string, number[]>;
}

function group(targets: string[]): Map<string, Group> {
  const groups = new Map<string, Group>();
  const refused: string[] = [];
  for (const { file, result } of targets.flatMap(load)) {
    if (!isValid(result)) {
      refused.push(file);
      continue;
    }
    const key = workloadKey(result);
    const g = groups.get(key) ?? { heads: new Set<string>(), metrics: {} };
    g.heads.add(result.gitHead ?? "unknown");
    for (const [metric, values] of Object.entries(headlineMetrics(result))) {
      (g.metrics[metric] ??= []).push(...values);
    }
    groups.set(key, g);
  }
  if (refused.length > 0) {
    throw new Error(
      `runs whose apparatus checks failed (see their "integrity"):\n  ${refused.join("\n  ")}`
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
    before.median > 0 && after.median > 0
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
        if (g.heads.size > 1) {
          throw new Error(
            `A-vs-A runs of ${key} come from different builds: ${[...g.heads].join(", ")}`
          );
        }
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
