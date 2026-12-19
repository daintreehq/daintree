import {
  MAX_AGENT_USAGE_ACCOUNT_NAMES,
  MAX_AGENT_USAGE_ACCOUNT_NAME_CHARS,
  MAX_AGENT_USAGE_SHORTLIST,
  type AgentUsageReading,
  type AntigravityAgentUsageReading,
} from "../types/ipc/agentUsage.js";
import type { AntigravityQuotaGroup, AntigravityQuotaWindow } from "../types/ipc/agentQuota.js";

/** Names cut to what a link carries, so a long preset list never costs a host its reading. */
export function boundAgentUsageAccountNames(names: readonly string[]): string[] {
  return names
    .slice(0, MAX_AGENT_USAGE_ACCOUNT_NAMES)
    .map((name) => name.slice(0, MAX_AGENT_USAGE_ACCOUNT_NAME_CHARS));
}

/**
 * The fixed point past which a reading takes the attention tone (#17318). It
 * applies to any percent Claude Code printed too, and its "approaching" and
 * hit-limit messages count as past it.
 */
export const AGENT_USAGE_ATTENTION_PERCENT = 80;

/** How often main asks Codex, or Antigravity, for the quota of an account with an agent running. */
export const AGENT_USAGE_CODEX_READ_INTERVAL_MS = 5 * 60_000;

/**
 * A Codex or Antigravity reading older than this missed its read. Judged by the five-minute
 * cadence, not the two minutes Settings uses, which would read stale most of
 * the time; the slack covers the watch's own tick and a slow read.
 */
export const AGENT_USAGE_STALE_AFTER_MS = AGENT_USAGE_CODEX_READ_INTERVAL_MS + 2 * 60_000;

/**
 * How firmly a reading says the limit is near. A hit limit outranks
 * everything; a figure at or past the threshold outranks "approaching", which
 * outranks a figure under it: the threshold is where an unquantified message
 * sits, so "12% used" never hides "approaching". No percent is made up for a
 * message that gave none.
 */
function rank(
  reading: AgentUsageReading,
  now?: number
): [tier: number, percent: number, over: number] {
  if (reading.agentId === "antigravity") {
    const windows = antigravityWindowsShown(reading, now).map(({ window }) => window);
    if (windows.length === 0) return [0, 0, 0];
    const percent = Math.max(...windows.map((window) => window.usedPercent));
    return [percent >= AGENT_USAGE_ATTENTION_PERCENT ? 3 : 1, percent, 0];
  }
  if (reading.agentId === "claude") {
    if (reading.statement === "reached") return [4, 0, 0];
    if (reading.usedPercent === null || reading.statement === "approaching") return [2, 0, 0];
  }
  const percent = reading.usedPercent ?? 0;
  const over = reading.agentId === "claude" && reading.statement === "over" ? 1 : 0;
  return [percent >= AGENT_USAGE_ATTENTION_PERCENT ? 3 : 1, percent, over];
}

/**
 * Past the threshold, or a message that says it is near or reached. With
 * `now`, an Antigravity window whose reset has passed no longer counts.
 */
export function isAgentUsagePastAttention(reading: AgentUsageReading, now?: number): boolean {
  return rank(reading, now)[0] >= 2;
}

/**
 * An Antigravity reading's windows with their groups, less any whose reset
 * has passed by `now`: that window is over, and no figure is guessed for the
 * one that follows it. Every window without `now`.
 */
export function antigravityWindowsShown(
  reading: AntigravityAgentUsageReading,
  now?: number
): Array<{ group: AntigravityQuotaGroup; window: AntigravityQuotaWindow }> {
  if (reading.quota.status !== "ok") return [];
  return reading.quota.groups.flatMap((group) =>
    group.windows
      .filter((window) => now === undefined || window.resetsAt === null || window.resetsAt > now)
      .map((window) => ({ group, window }))
  );
}

/**
 * When what a reading shows next changes: it ends, or one of an Antigravity
 * reading's windows resets. Infinity when nothing is left to change.
 */
export function agentUsageNextChange(reading: AgentUsageReading, now: number): number {
  const ends = [agentUsageShownUntil(reading)];
  if (reading.agentId === "antigravity") {
    for (const { window } of antigravityWindowsShown(reading, now)) {
      if (window.resetsAt !== null) ends.push(window.resetsAt);
    }
  }
  return Math.min(...ends.filter((at) => at > now));
}

/**
 * How long the sidebar shows a reading after it was last observed (#18159).
 * Daintree never reads credentials, so a login switched since leaves no trace
 * but the reading's age; the account picker and Settings keep theirs.
 */
export const AGENT_USAGE_SHOWN_FOR_MS = 6 * 60 * 60_000;

/** When the sidebar stops showing a reading: at its reset, or once it has aged out. */
export function agentUsageShownUntil(reading: AgentUsageReading): number {
  const agedOutAt = reading.observedAt + AGENT_USAGE_SHOWN_FOR_MS;
  return reading.resetsAt === null ? agedOutAt : Math.min(reading.resetsAt, agedOutAt);
}

/** A reading whose reset has passed describes a window that is over; one seen too long ago may be another login's. */
export function hasAgentUsageEnded(reading: AgentUsageReading, now: number): boolean {
  return agentUsageShownUntil(reading) <= now;
}

/**
 * Positive when `a` is tighter than `b`. Equal ranks go to the newer reading,
 * then to the shorter Codex window, which resets sooner.
 */
export function compareAgentUsage(a: AgentUsageReading, b: AgentUsageReading): number {
  const left = rank(a);
  const right = rank(b);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  if (a.observedAt !== b.observedAt) return a.observedAt - b.observedAt;
  if (a.agentId === "codex" && b.agentId === "codex") {
    return b.windowDurationMins - a.windowDurationMins;
  }
  return 0;
}

/**
 * The tightest reading still shown, one per agent, in the order each agent
 * first appears. The first of two equal readings stands.
 */
export function tightestAgentUsage<T>(
  items: readonly T[],
  readingOf: (item: T) => AgentUsageReading,
  now: number
): T[] {
  const best = new Map<AgentUsageReading["agentId"], T>();
  for (const item of items) {
    const reading = readingOf(item);
    if (hasAgentUsageEnded(reading, now)) continue;
    const current = best.get(reading.agentId);
    if (current === undefined || compareAgentUsage(reading, readingOf(current)) > 0) {
      best.set(reading.agentId, item);
    }
  }
  return [...best.values()];
}

/**
 * Per agent, the tightest reading still shown and the tightest of the rest
 * shown longer: what takes over once it resets or ages out. Sent together, so
 * a machine whose clock reaches that moment first still has the next reading
 * to show. With them, every reading tighter than all of its agent's newer
 * ones, so a sidebar that stopped showing whatever was observed up to some
 * moment (#18425) still has the tightest of what came after, whatever the
 * moment. In the order given, so a tie goes the same way as it would among
 * every reading; at most `MAX_AGENT_USAGE_SHORTLIST`, the newest of those
 * extras kept first.
 */
export function agentUsageWithSuccessors(
  readings: readonly AgentUsageReading[],
  now: number
): AgentUsageReading[] {
  const kept = new Set<AgentUsageReading>();
  for (const winner of tightestAgentUsage(readings, (reading) => reading, now)) {
    kept.add(winner);
    const until = agentUsageShownUntil(winner);
    const [successor] = tightestAgentUsage(
      readings.filter(
        (reading) =>
          reading !== winner &&
          reading.agentId === winner.agentId &&
          agentUsageShownUntil(reading) > until
      ),
      (reading) => reading,
      now
    );
    if (successor) kept.add(successor);
  }
  // A moment at a time, newest first: what one read saw counts as one, its
  // tightest picked as among every reading, so a looser window of the same
  // read never rides along.
  const byMoment = new Map<number, AgentUsageReading[]>();
  for (const reading of readings) {
    const moment = byMoment.get(reading.observedAt);
    if (moment) moment.push(reading);
    else byMoment.set(reading.observedAt, [reading]);
  }
  const tightestSoFar = new Map<AgentUsageReading["agentId"], AgentUsageReading>();
  const moments = [...byMoment.keys()].sort((a, b) => b - a);
  for (const moment of moments) {
    for (const reading of tightestAgentUsage(byMoment.get(moment)!, (entry) => entry, now)) {
      const tightest = tightestSoFar.get(reading.agentId);
      if (tightest !== undefined && compareAgentUsage(reading, tightest) <= 0) continue;
      tightestSoFar.set(reading.agentId, reading);
      if (kept.has(reading)) continue;
      // Past the cap, the oldest of these go: the newer a moment, the likelier a clear reaches it.
      if (kept.size >= MAX_AGENT_USAGE_SHORTLIST) return readings.filter((r) => kept.has(r));
      kept.add(reading);
    }
  }
  return readings.filter((reading) => kept.has(reading));
}
