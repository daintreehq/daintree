import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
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
// A run is a result .json or a directory of them. Results are grouped by rate
// tier; tiers are never pooled.

function load(target: string): CachedStreamingResult[] {
  const files = statSync(target).isDirectory()
    ? readdirSync(target)
        .filter((name) => name.endsWith(".json"))
        .map((name) => path.join(target, name))
    : [target];
  return files.map((file) => JSON.parse(readFileSync(file, "utf8")) as CachedStreamingResult);
}

function byTier(results: CachedStreamingResult[]): Map<string, Record<string, number[]>> {
  const tiers = new Map<string, Record<string, number[]>>();
  for (const result of results) {
    const pooled = tiers.get(result.config.rate.name) ?? {};
    for (const [key, values] of Object.entries(headlineMetrics(result))) {
      (pooled[key] ??= []).push(...values);
    }
    tiers.set(result.config.rate.name, pooled);
  }
  return tiers;
}

const fmt = (v: number | null, digits = 1) => (v === null ? "-" : v.toFixed(digits));

function noiseRow(key: string, s: SpreadSummary): string {
  return `${key.padEnd(42)} n=${String(s.n).padStart(3)}  median ${fmt(s.median).padStart(9)}  range ${fmt(s.min)}..${fmt(s.max)}  iqr ${fmt(s.iqr)}  max/min ${fmt(s.maxOverMin, 2)}  ${s.resolution}`;
}

export function main(argv: string[]): number {
  const beforeAt = argv.indexOf("--before");
  const afterAt = argv.indexOf("--after");
  if (argv.length === 0 || beforeAt >= 0 !== afterAt >= 0) {
    console.error(
      "usage: npm run perf cached-project-streaming-compare -- <runs...>\n" +
        "       npm run perf cached-project-streaming-compare -- --before <runs...> --after <runs...>"
    );
    return 1;
  }

  if (beforeAt < 0) {
    for (const [tier, metrics] of byTier(argv.flatMap(load))) {
      console.log(`\n── A-vs-A spread, tier ${tier} ──`);
      for (const key of Object.keys(metrics).sort())
        console.log(noiseRow(key, spread(metrics[key]!)));
    }
    return 0;
  }

  const [first, second] = beforeAt < afterAt ? [beforeAt, afterAt] : [afterAt, beforeAt];
  const firstArgs = argv.slice(first + 1, second);
  const secondArgs = argv.slice(second + 1);
  const before = byTier((beforeAt < afterAt ? firstArgs : secondArgs).flatMap(load));
  const after = byTier((beforeAt < afterAt ? secondArgs : firstArgs).flatMap(load));
  for (const [tier, b] of before) {
    const a = after.get(tier);
    if (!a) continue;
    console.log(`\n── before → after, tier ${tier} ──`);
    for (const key of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
      const sb = spread(b[key] ?? []);
      const sa = spread(a[key] ?? []);
      const ratio =
        sb.median !== null && sa.median !== null && sb.median !== 0 ? sa.median / sb.median : null;
      const separated =
        sb.min !== null && sa.min !== null && (sa.max! < sb.min || sa.min > sb.max!);
      console.log(
        `${key.padEnd(42)} ${fmt(sb.median).padStart(9)} → ${fmt(sa.median).padStart(9)}  ×${fmt(ratio, 2)}  ${separated ? "ranges separate" : "ranges overlap"}  (before ${sb.resolution})`
      );
    }
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
