import type { HostMetricsSummary } from "../../../shared/types/remoteHosts.js";
import { elapsedSince, stampNow, type ElapsedStamp } from "../link/elapsed.js";
import { HostMetricsSampler, type HostSampleSources } from "./sampler.js";
import type { SummaryReceipt } from "./summaryReceipt.js";

/** Between the two readings: CPU is the change in core times across it. */
export const LOCAL_SAMPLE_GAP_MS = 1_000;
/** Both readings and the gap between them. */
export const LOCAL_SAMPLE_BUDGET_MS = 3_000;

export interface LocalSample {
  summary: HostMetricsSummary;
  /** When the answering reading began, on this machine's own clocks. */
  receipt: SummaryReceipt;
}

export interface LocalSampleOptions {
  clock?: () => ElapsedStamp;
  gapMs?: number;
  budgetMs?: number;
}

/**
 * One reading of this machine for one request (#18475), on a sampler of its
 * own: the shared loop is neither started nor read, so no timer or summary is
 * left behind. The first reading only gives CPU its baseline; the second, a
 * gap later, is the answer, aged from when it began. A field the budget didn't
 * cover is unknown, and a read that fails altogether answers null.
 */
export async function sampleLocalOnce(
  sources: HostSampleSources,
  options: LocalSampleOptions = {}
): Promise<LocalSample | null> {
  const clock = options.clock ?? stampNow;
  const gapMs = options.gapMs ?? LOCAL_SAMPLE_GAP_MS;
  const budgetMs = options.budgetMs ?? LOCAL_SAMPLE_BUDGET_MS;
  const startedAt = clock();
  const spent = () => elapsedSince(startedAt, clock());
  // A read that stalls past the answer must not let the sampler start more:
  // nothing could take what they read. Closed on answering rather than at a
  // clock time, so no read a reading still waits on is ever refused, which the
  // sampler would take as absent (no cgroup limit) rather than unknown.
  let answered = false;
  const open = () => !answered;
  const gated: HostSampleSources = {
    ...sources,
    readText: (path) => (open() ? sources.readText(path) : Promise.resolve(null)),
    run: (command, args) => (open() ? sources.run(command, args) : Promise.resolve(null)),
    listDir: (path) => (open() ? sources.listDir(path) : Promise.resolve([])),
  };
  const sampler = new HostMetricsSampler(gated);
  try {
    await sampler.sample(gapMs);
    const wait = gapMs - spent();
    if (wait > 0) await delay(wait);
    const at = clock();
    const remaining = budgetMs - elapsedSince(startedAt, at);
    if (remaining <= 0) return null;
    const summary = await sampler.sample(remaining);
    return {
      summary,
      receipt: { receivedAt: at.wall, at, hostAgeMs: 0, maxAgeMs: 0, timed: true },
    };
  } catch {
    return null;
  } finally {
    answered = true;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
