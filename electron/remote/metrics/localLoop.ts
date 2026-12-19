import { createCapacitySampleSources, createHostSampleSources } from "./hostSources.js";
import { sampleLocalOnce, type LocalSample } from "./localSample.js";
import { HostMetricsSampler } from "./sampler.js";
import { SummaryLoop } from "./summaryLoop.js";

let shared: SummaryLoop | null = null;
let reading: Promise<LocalSample | null> | null = null;

/** This machine's one loop, built on first use so nothing samples until something listens. */
export function getLocalSummaryLoop(): SummaryLoop {
  shared ??= new SummaryLoop(new HostMetricsSampler(createHostSampleSources()));
  return shared;
}

/**
 * One reading of this machine's capacity for whoever asks (#18475): callers
 * that ask while one is being taken share it, and nothing is kept after.
 */
export function takeLocalSample(): Promise<LocalSample | null> {
  reading ??= sampleLocalOnce(createCapacitySampleSources()).finally(() => {
    reading = null;
  });
  return reading;
}
