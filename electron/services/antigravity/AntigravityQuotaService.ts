/**
 * Antigravity account quota, read through `agy usage --json` (#18414): the
 * CLI's own read-only command, which runs no turn and spends no tokens. The
 * answer carries every model group with its weekly and 5-hour buckets; each
 * group is a quota of its own and is kept apart. Nothing here reads agy's
 * credentials or config files: the command runs with the sign-in settings
 * passed through, and only its printed answer is read.
 */

import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import {
  MAX_ANTIGRAVITY_QUOTA_GROUPS,
  MAX_ANTIGRAVITY_QUOTA_NAME_CHARS,
  MAX_ANTIGRAVITY_QUOTA_WINDOWS,
  type AntigravityQuota,
  type AntigravityQuotaGroup,
  type AntigravityQuotaUnavailableReason,
  type AntigravityQuotaWindow,
} from "../../../shared/types/ipc/agentQuota.js";
import type { AgentCliDetail } from "../../../shared/types/ipc/system.js";
import { isAgentLaunchable } from "../../../shared/utils/agentAvailability.js";
import { execFileWithTreeKill } from "../../utils/execFileWithTreeKill.js";
import { cliSpawnTarget } from "../../utils/windowsCliSpawn.js";
import { buildAgyProbeEnv } from "./agyProbeEnv.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("main:antigravityQuota");

// agy asks its server before it prints, as `agy models` does.
const AGY_USAGE_TIMEOUT_MS = 15_000;
const MAX_AGY_USAGE_BUFFER = 256 * 1024;
/** An RFC 3339 time with its zone, as agy sends `reset_time`; `Date.parse` alone takes "0". */
const RESET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

export interface AntigravityQuotaAnswer {
  quota: AntigravityQuota;
  /** Epoch ms the answer arrived. */
  observedAt: number;
}

export interface AntigravityQuotaDeps {
  /** The detected copy of agy, so the read runs the binary a launch would. */
  getCliDetail?: () => Promise<AgentCliDetail | null | undefined>;
  execFile?: typeof execFileWithTreeKill;
  now?: () => number;
}

function unavailable(reason: AntigravityQuotaUnavailableReason): AntigravityQuota {
  return { status: "unavailable", reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A bucket as agy sent it, or null when any field it sent can't be read. */
function toWindow(raw: unknown): AntigravityQuotaWindow | null {
  if (!isRecord(raw)) return null;
  const { window, remaining_fraction: remaining, reset_time: resetTime } = raw;
  if (typeof window !== "string" || !window.trim()) return null;
  if (window.length > MAX_ANTIGRAVITY_QUOTA_NAME_CHARS) return null;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;
  if (remaining < 0 || remaining > 1) return null;
  let resetsAt: number | null = null;
  // An absent reset shows none; a reset sent in a form this can't read isn't guessed at.
  if (resetTime !== undefined && resetTime !== null) {
    if (typeof resetTime !== "string" || !RESET_TIME.test(resetTime)) return null;
    const parsed = Date.parse(resetTime);
    if (!Number.isFinite(parsed)) return null;
    resetsAt = parsed;
  }
  // To a tenth, so 0.8 remaining reads 20% everywhere rather than 19.999…%.
  const usedPercent = Math.round((1 - remaining) * 1000) / 10;
  return { window: window.trim(), usedPercent, resetsAt };
}

function toGroup(raw: unknown): AntigravityQuotaGroup | null {
  if (!isRecord(raw)) return null;
  const { name, buckets } = raw;
  if (typeof name !== "string" || !name.trim()) return null;
  if (name.length > MAX_ANTIGRAVITY_QUOTA_NAME_CHARS) return null;
  if (!Array.isArray(buckets) || buckets.length === 0) return null;
  if (buckets.length > MAX_ANTIGRAVITY_QUOTA_WINDOWS) return null;
  const windows = buckets.map(toWindow);
  if (windows.some((window) => window === null)) return null;
  const read = windows as AntigravityQuotaWindow[];
  // Two buckets for one window would leave the figure to whichever came last.
  if (new Set(read.map((window) => window.window)).size !== read.length) return null;
  return { name: name.trim(), windows: read };
}

/** The JSON envelope agy printed, allowing for a line it wrote before it. */
function parseEnvelope(output: string): Record<string, unknown> | null {
  const text = output.trim();
  if (!text) return null;
  for (const candidate of [text, text.slice(text.indexOf("{"))]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Tried again from the first brace.
    }
  }
  return null;
}

/**
 * Read what `agy usage --json` printed. Groups and their buckets are kept as
 * agy named and ordered them. A group or bucket this can't read makes the
 * whole answer unreadable rather than showing the rest as the whole picture.
 */
export function parseAntigravityUsage(output: string): AntigravityQuota {
  const envelope = parseEnvelope(output);
  if (!envelope) return unavailable("unsupported-response");
  if (typeof envelope.status !== "string") return unavailable("unsupported-response");
  if (envelope.status !== "SUCCESS") return unavailable("read-failed");
  const command = envelope.command;
  if (!isRecord(command) || !isRecord(command.data)) return unavailable("unsupported-response");
  if (command.name !== undefined && command.name !== "usage") {
    return unavailable("unsupported-response");
  }
  const { groups } = command.data;
  if (groups === undefined || groups === null) return unavailable("no-groups");
  if (!Array.isArray(groups)) return unavailable("unsupported-response");
  if (groups.length === 0) return unavailable("no-groups");
  if (groups.length > MAX_ANTIGRAVITY_QUOTA_GROUPS) return unavailable("unsupported-response");
  const read = groups.map(toGroup);
  if (read.some((group) => group === null)) return unavailable("unsupported-response");
  return { status: "ok", groups: read as AntigravityQuotaGroup[] };
}

/**
 * The binary a launch would run, or null when none can: a chosen copy that is
 * missing runs nothing rather than another copy, and a WSL-only install can't
 * be run from here. The registry command from PATH before the first check.
 * Only what the last availability check published: starting a check could
 * read agy's sign-in settings, which a quota read never does.
 */
async function resolveAgyCommand(deps: AntigravityQuotaDeps): Promise<string | null> {
  const command = getEffectiveAgentConfig("antigravity")?.command ?? "agy";
  const lookup = deps.getCliDetail ?? defaultCliDetail;
  let detail: AgentCliDetail | null | undefined;
  try {
    detail = await lookup();
  } catch {
    return command;
  }
  if (!detail) return command;
  if (!isAgentLaunchable(detail.state) || detail.via === "wsl") return null;
  if (detail.resolvedPath) return detail.resolvedPath;
  return detail.chosenPath !== undefined ? null : command;
}

async function defaultCliDetail(): Promise<AgentCliDetail | null | undefined> {
  const { getCliAvailabilityServiceRef } = await import("../../window/serviceRefs.js");
  return getCliAvailabilityServiceRef()?.getDetails()?.antigravity;
}

interface ExecFailure {
  code?: unknown;
  killed?: boolean;
  stdout?: unknown;
}

/**
 * Ask agy for its quota once. Null when `stillWanted` answered false before
 * agy started: that read was never made. Never rejects.
 */
export async function readAntigravityQuota(
  stillWanted: () => boolean | Promise<boolean>,
  deps: AntigravityQuotaDeps = {}
): Promise<AntigravityQuotaAnswer | null> {
  const now = deps.now ?? Date.now;
  const answer = (quota: AntigravityQuota): AntigravityQuotaAnswer => ({
    quota,
    observedAt: now(),
  });
  const command = await resolveAgyCommand(deps);
  if (!command) return answer(unavailable("cli-missing"));
  const exec = deps.execFile ?? execFileWithTreeKill;
  let stdout: string;
  try {
    const env = buildAgyProbeEnv();
    const target = await cliSpawnTarget(command, ["usage", "--json"], process.platform, { env });
    // Last, after every wait, so a watch that stopped wanting it spawns nothing.
    if (!(await stillWanted())) return null;
    const output = await exec(target.command, target.args, {
      timeout: AGY_USAGE_TIMEOUT_MS,
      maxBuffer: MAX_AGY_USAGE_BUFFER,
      shell: target.shell,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      windowsHide: true,
      env: { ...env, ...target.env },
    });
    stdout = String(output.stdout);
  } catch (error: unknown) {
    const failure = (error ?? {}) as ExecFailure;
    if (failure.code === "ENOENT") return answer(unavailable("cli-missing"));
    // Before `killed`: an overflow kills the child too.
    if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return answer(unavailable("unsupported-response"));
    }
    if (failure.killed === true) return answer(unavailable("timeout"));
    // A failing exit may still print the envelope that says why.
    const printed = typeof failure.stdout === "string" ? parseEnvelope(failure.stdout) : null;
    const quota = printed ? parseAntigravityUsage(failure.stdout as string) : null;
    logger.warn("agy usage failed", { code: failure.code });
    return answer(quota && quota.status === "unavailable" ? quota : unavailable("read-failed"));
  }
  return answer(parseAntigravityUsage(stdout));
}
