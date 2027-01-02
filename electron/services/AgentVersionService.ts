import * as semver from "semver";
import { runCliVersionProbe } from "../utils/cliVersionProbe.js";
import {
  getEffectiveAgentConfig,
  getEffectiveAgentIds,
} from "../../shared/config/agentRegistry.js";
import type { AgentCliCopy, AgentVersionInfo } from "../../shared/types/ipc/system.js";
import type { AgentId } from "../../shared/types/agent.js";
import { CliAvailabilityService } from "./CliAvailabilityService.js";
import { isAgentInstalled, isAgentLaunchable } from "../../shared/utils/agentAvailability.js";
import { scrubSecrets } from "../../shared/utils/secretScrubber.js";
import { stripAnsiAndOscCodes } from "../../shared/utils/urlUtils.js";

interface CachedVersionInfo {
  info: AgentVersionInfo;
  timestamp: number;
}

/** How much of a line a copy printed instead of a version is worth showing. */
const REPORTED_LINE_MAX_LENGTH = 80;
/** Version probes running at once for copies, across every agent. */
const MAX_CONCURRENT_COPY_PROBES = 2;

/**
 * How long a launch waits on its executable's version, resolution included,
 * before going ahead without it. A healthy CLI answers in well under a second.
 */
const LAUNCH_PROBE_BUDGET_MS = 5000;

/**
 * Where a launch looks its executable up: the pane's directory, and the
 * variables that decide which file a command name finds there (PATH, and on
 * Windows PATHEXT and NODE_PATH), as the pane's own environment holds them.
 */
export interface VersionProbeContext {
  cwd?: string;
  lookupEnv?: Readonly<Record<string, string>>;
}

const LAUNCH_VERSION_LINE =
  /^(?:(\S+)\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

/**
 * The version a launch's executable printed on a line of its own (`2.5.1`,
 * `v2.5.1`, or after the CLI's own name, `opencode v2.5.1`), so a version in a
 * notice (`Update available: 2.5.1`, `Previous 1.19.4`) is never taken for it.
 * Null unless exactly one version reads that way.
 */
export function launchReportedVersion(output: string, programName: string): string | null {
  const found = new Set<string>();
  for (const line of stripAnsiAndOscCodes(output).split(/\r?\n/)) {
    const match = LAUNCH_VERSION_LINE.exec(line.trim());
    if (!match?.[2] || !semver.valid(match[2])) continue;
    if (match[1] !== undefined && match[1].toLowerCase() !== programName.toLowerCase()) continue;
    found.add(match[2]);
  }
  return found.size === 1 ? [...found][0]! : null;
}
/**
 * Agents checked at once by {@link AgentVersionService.getVersions}. Each check
 * forks its CLI through a shell and PATH lookup, so asking every registered
 * agent together is a cold burst of processes for one settings read.
 */
const MAX_CONCURRENT_VERSION_CHECKS = 4;

export class AgentVersionService {
  private cache = new Map<AgentId, CachedVersionInfo>();
  private readonly CACHE_TTL_MS = 12 * 60 * 60 * 1000;
  private readonly TIMEOUT_MS = 10000;
  private readonly COPY_PROBE_START_GRACE_MS = 5000;
  private inFlightChecks = new Map<AgentId, Promise<AgentVersionInfo>>();
  /** Installed-only reads under way, which a launch gate shares rather than repeats. */
  private inFlightInstalledReads = new Map<AgentId, Promise<string | null>>();
  /** Bumped when the copy an agent launches changes, so no older answer is kept. */
  private readonly generations = new Map<string, number>();
  private runningCopyProbes = 0;
  private readonly copyProbeWaiters: Array<() => void> = [];

  constructor(private cliAvailabilityService: CliAvailabilityService) {}

  private toErrorString(error: unknown): string {
    if (error instanceof Error && typeof error.message === "string" && error.message.trim()) {
      return error.message;
    }
    if (typeof error === "string" && error.trim()) {
      return error;
    }
    return "Unknown error";
  }

  private createErrorInfo(agentId: AgentId, error: unknown): AgentVersionInfo {
    return {
      agentId,
      installedVersion: null,
      latestVersion: null,
      updateAvailable: false,
      lastChecked: Date.now(),
      error: this.toErrorString(error),
    };
  }

  /**
   * Forgets what is known about an agent's version once the copy it launches
   * changes. A check already under way still answers its caller, but its answer
   * is never kept for anyone else.
   */
  invalidate(agentId: string): void {
    this.generations.set(agentId, (this.generations.get(agentId) ?? 0) + 1);
    this.cache.delete(agentId as AgentId);
    this.inFlightChecks.delete(agentId as AgentId);
    this.inFlightInstalledReads.delete(agentId as AgentId);
  }

  async getVersions(refresh = false): Promise<AgentVersionInfo[]> {
    const agentIds = getEffectiveAgentIds();
    const results = await settleWithConcurrency(
      agentIds,
      MAX_CONCURRENT_VERSION_CHECKS,
      (agentId) => this.getVersion(agentId as AgentId, refresh)
    );

    return results.map((result, index) => {
      const agentId = agentIds[index] as AgentId;
      if (result.status === "fulfilled") {
        return result.value;
      }

      return this.createErrorInfo(agentId, result.reason);
    });
  }

  async getVersion(agentId: AgentId, refresh = false): Promise<AgentVersionInfo> {
    let config;
    try {
      config = getEffectiveAgentConfig(agentId);
    } catch (error) {
      return this.createErrorInfo(agentId, error);
    }
    if (!config) {
      return {
        agentId,
        installedVersion: null,
        latestVersion: null,
        updateAvailable: false,
        lastChecked: null,
        error: `Unknown agent: ${agentId}`,
      };
    }

    if (!refresh) {
      const inFlight = this.inFlightChecks.get(agentId);
      if (inFlight) {
        return inFlight;
      }

      const cached = this.cache.get(agentId);
      if (cached) {
        const age = Date.now() - cached.timestamp;
        if (age < this.CACHE_TTL_MS) {
          return cached.info;
        }
      }
    }

    const generation = this.generations.get(agentId);
    const checkPromise = this.checkVersion(agentId);
    this.inFlightChecks.set(agentId, checkPromise);

    try {
      const result = await checkPromise;
      if (this.generations.get(agentId) === generation) {
        this.cache.set(agentId, { info: result, timestamp: Date.now() });
      }
      return result;
    } catch (error) {
      return this.createErrorInfo(agentId, error);
    } finally {
      // Promise-identity guard: a `refresh=true` call bypasses the in-flight
      // check and overwrites this entry, so an older probe settling later must
      // only evict its OWN promise. Deleting unconditionally would drop a newer
      // refresh probe's entry and let a concurrent caller miss dedup.
      if (this.inFlightChecks.get(agentId) === checkPromise) {
        this.inFlightChecks.delete(agentId);
      }
    }
  }

  /**
   * Every copy of an agent's CLI on this machine, each asked for its own version
   * by path. {@link getVersion} runs the registry command, so it can only ever
   * describe whichever copy PATH reaches first.
   *
   * Never cached: this is read when someone goes looking for why an update didn't
   * take, so an answer from before that update would hide what they came to see.
   */
  async getCopies(agentId: string): Promise<AgentCliCopy[]> {
    const config = getEffectiveAgentConfig(agentId);
    if (!config) return [];
    const paths = await this.cliAvailabilityService.findCopies(agentId, config);
    const detail = this.cliAvailabilityService.getDetails()?.[agentId];
    // A chosen copy that can't launch leaves every copy found unmarked.
    const launchPath = detail && isAgentLaunchable(detail.state) ? detail.resolvedPath : null;
    const versionArgs = config.version?.args;
    return Promise.all(
      paths.map(async (path) => ({
        path,
        version: versionArgs ? await this.readCopyVersion(path, versionArgs) : null,
        launches: path === launchPath,
      }))
    );
  }

  /**
   * The version one copy of an agent's CLI reports, asked now and by its path,
   * or null when it prints none. For callers keying something on the exact
   * binary they run, which a cached or PATH-resolved reading can't promise.
   */
  async readVersionAt(agentId: string, path: string): Promise<string | null> {
    const args = getEffectiveAgentConfig(agentId)?.version?.args;
    if (!args) return null;
    try {
      return this.parseVersion(
        await this.withCopyProbeSlot(() => this.withCopyProbeDeadline(path, args))
      );
    } catch {
      return null;
    }
  }

  /**
   * The version the executable a launch starts says it is, asked now, as it
   * names it (a path, or a bare command its PATH finds), from the launch's own
   * directory and PATH. Never a cached reading, which can predate a relink.
   * Outside the copy probes' slots and within {@link LAUNCH_PROBE_BUDGET_MS} all
   * told, so a launch never queues behind Settings or a hung shim. Null when it
   * names no single version or doesn't answer in time.
   */
  async readLaunchExecutableVersion(
    agentId: string,
    executable: string,
    context: VersionProbeContext = {}
  ): Promise<string | null> {
    const config = getEffectiveAgentConfig(agentId);
    const args = config?.version?.args;
    if (!config || !args) return null;
    const programName = (config.command.split(/[\\/]/).pop() ?? config.command).replace(
      /\.(?:cmd|exe|bat|com|ps1)$/i,
      ""
    );
    try {
      return launchReportedVersion(
        await this.withProbeDeadline(executable, args, LAUNCH_PROBE_BUDGET_MS, context),
        programName
      );
    } catch {
      return null;
    }
  }

  private async readCopyVersion(path: string, args: string[]): Promise<string | null> {
    try {
      return this.reportedVersion(
        await this.withCopyProbeSlot(() => this.withCopyProbeDeadline(path, args))
      );
    } catch {
      return null;
    }
  }

  /**
   * What a copy said it was. Coercion would turn "error 12" into 12.0.0, a version
   * nothing reported, so output without a version shows as its first line instead.
   */
  private reportedVersion(output: string): string | null {
    const text = stripAnsiAndOscCodes(output);
    const matched = this.matchVersion(text);
    if (matched) return matched;
    const firstLine = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine ? scrubSecrets(firstLine).slice(0, REPORTED_LINE_MAX_LENGTH) : null;
  }

  /**
   * The probe's own deadline starts once its child spawns, and working out how to
   * spawn a Windows path reads the disk first. A share that dropped since the copy
   * was found must not hold a slot for good, leaving every other agent's copies
   * waiting behind it.
   */
  private withCopyProbeDeadline(path: string, args: string[]): Promise<string> {
    return this.withProbeDeadline(path, args, this.TIMEOUT_MS + this.COPY_PROBE_START_GRACE_MS);
  }

  private async withProbeDeadline(
    path: string,
    args: string[],
    deadlineMs: number,
    context?: VersionProbeContext
  ): Promise<string> {
    const abandoned = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<string>((resolve) => {
      timer = setTimeout(() => {
        abandoned.abort();
        resolve("");
      }, deadlineMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        this.runVersionProbe(path, args, abandoned.signal, context),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async withCopyProbeSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.runningCopyProbes < MAX_CONCURRENT_COPY_PROBES) {
      this.runningCopyProbes++;
    } else {
      // A finishing probe hands its slot straight to the waiter it wakes.
      await new Promise<void>((resolve) => this.copyProbeWaiters.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.copyProbeWaiters.shift();
      if (next) next();
      else this.runningCopyProbes--;
    }
  }

  /**
   * The installed CLI's version alone, for a launch that gates on it: the
   * cached reading while it's fresh, else the CLI asked directly, and never
   * the latest release, so no launch waits on the network. `refresh` asks the
   * CLI past the cache and past any read under way, which may predate an
   * upgrade; other callers share the latest read. Null when it can't be told.
   */
  async getInstalledVersionForLaunch(agentId: AgentId, refresh = false): Promise<string | null> {
    if (!refresh) {
      const cached = this.cache.get(agentId);
      if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
        return cached.info.installedVersion;
      }
      const inFlight = this.inFlightInstalledReads.get(agentId);
      if (inFlight) return inFlight;
    }
    const read = this.getInstalledVersion(agentId).catch(() => null);
    this.inFlightInstalledReads.set(agentId, read);
    try {
      return await read;
    } finally {
      if (this.inFlightInstalledReads.get(agentId) === read) {
        this.inFlightInstalledReads.delete(agentId);
      }
    }
  }

  private async checkVersion(agentId: AgentId): Promise<AgentVersionInfo> {
    const config = getEffectiveAgentConfig(agentId);
    if (!config) {
      return {
        agentId,
        installedVersion: null,
        latestVersion: null,
        updateAvailable: false,
        lastChecked: Date.now(),
        error: `Unknown agent: ${agentId}`,
      };
    }

    const availability = await this.cliAvailabilityService.checkAvailability();
    if (!isAgentInstalled(availability[agentId])) {
      return {
        agentId,
        installedVersion: null,
        latestVersion: null,
        updateAvailable: false,
        lastChecked: Date.now(),
      };
    }

    const [installedResult, latestResult] = await Promise.allSettled([
      this.getInstalledVersion(agentId),
      this.getLatestVersion(agentId),
    ]);

    let installedVersion: string | null = null;
    let latestVersion: string | null = null;
    const errors: string[] = [];

    if (installedResult.status === "fulfilled") {
      installedVersion = installedResult.value;
    } else {
      errors.push(`Failed to get installed version: ${this.toErrorString(installedResult.reason)}`);
    }

    if (latestResult.status === "fulfilled") {
      latestVersion = latestResult.value;
    } else {
      errors.push(`Failed to get latest version: ${this.toErrorString(latestResult.reason)}`);
    }

    const error = errors.length > 0 ? errors.join("; ") : undefined;

    const updateAvailable = this.isUpdateAvailable(installedVersion, latestVersion);

    return {
      agentId,
      installedVersion,
      latestVersion,
      updateAvailable,
      lastChecked: Date.now(),
      error,
    };
  }

  private async getInstalledVersion(agentId: AgentId): Promise<string | null> {
    const config = getEffectiveAgentConfig(agentId);
    if (!config || !config.version) {
      return null;
    }

    // The copy that launches is asked by its path: the registry command answers
    // for whichever copy PATH reaches first, and for none when detection found
    // the CLI somewhere PATH doesn't go. A chosen copy that can't launch has no
    // stand-in.
    let command = config.command;
    const detail = (await this.cliAvailabilityService.getSettledDetails())?.[agentId];
    if (detail?.chosenPath !== undefined) {
      if (!isAgentLaunchable(detail.state) || !detail.resolvedPath) return null;
      command = detail.resolvedPath;
    } else if (detail && isAgentLaunchable(detail.state) && detail.resolvedPath) {
      command = detail.resolvedPath;
    }

    let output: string;
    try {
      output = await this.runVersionProbe(command, config.version.args);
    } catch (error: any) {
      if (error.code === "ENOENT") {
        return null;
      }
      // The thrown message is what flows into AgentVersionInfo.error (via
      // toErrorString → .message), so it is scrubbed/sanitized; the original is
      // preserved only as `cause` for local debugging, never surfaced to the UI.
      if (error.code === "EACCES") {
        throw new Error(`Permission denied: ${command}`, { cause: error });
      }
      throw new Error(`Command failed: ${scrubSecrets(error.message ?? "")}`, { cause: error });
    }

    return this.parseVersion(output);
  }

  private runVersionProbe(
    command: string,
    args: string[],
    abandoned?: AbortSignal,
    context?: VersionProbeContext
  ): Promise<string> {
    return runCliVersionProbe(command, args, {
      timeoutMs: this.TIMEOUT_MS,
      abandoned,
      logTag: "[AgentVersionService]",
      lookupEnv: context?.lookupEnv,
      cwd: context?.cwd,
    });
  }

  private async getLatestVersion(agentId: AgentId): Promise<string | null> {
    const config = getEffectiveAgentConfig(agentId);
    if (!config || !config.version) {
      return null;
    }

    if (config.version.githubRepo) {
      try {
        const githubVersion = await this.getLatestGitHubVersion(config.version.githubRepo);
        if (githubVersion) {
          return githubVersion;
        }
        console.warn(
          `[AgentVersionService] GitHub API returned null for ${agentId}, falling back to npm`
        );
      } catch (error: any) {
        console.warn(
          `[AgentVersionService] GitHub API failed for ${agentId}, falling back to npm:`,
          error.message
        );
      }
    }

    if (config.version.npmPackage) {
      return this.getLatestNpmVersion(config.version.npmPackage);
    }

    if (config.version.pypiPackage) {
      return this.getLatestPypiVersion(config.version.pypiPackage);
    }

    return null;
  }

  private async getLatestPypiVersion(packageName: string): Promise<string | null> {
    try {
      const url = `https://pypi.org/pypi/${packageName}/json`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.TIMEOUT_MS);

      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: {
            Accept: "application/json",
            "User-Agent": "Daintree-Electron",
          },
        });

        if (response.status === 404) {
          throw new Error(`PyPI package not found: ${packageName}`);
        }

        if (!response.ok) {
          throw new Error(`PyPI returned ${response.status}`);
        }

        const data = (await response.json()) as { info?: { version?: string } };
        const version = data.info?.version;
        if (typeof version !== "string" || !version) return null;
        return this.parseVersion(version);
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (error) {
      throw new Error(`Failed to fetch PyPI version: ${this.toErrorString(error)}`, {
        cause: error,
      });
    }
  }

  private async getLatestNpmVersion(packageName: string): Promise<string | null> {
    try {
      const url = `https://registry.npmjs.org/${packageName}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.TIMEOUT_MS);

      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: {
            Accept: "application/vnd.npm.install-v1+json",
            "User-Agent": "Daintree-Electron",
          },
        });

        if (!response.ok) {
          throw new Error(`npm registry returned ${response.status}`);
        }

        const data = await response.json();
        return data["dist-tags"]?.latest || null;
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (error: any) {
      throw new Error(`Failed to fetch npm version: ${this.toErrorString(error)}`);
    }
  }

  private async getLatestGitHubVersion(repo: string): Promise<string | null> {
    try {
      const url = `https://api.github.com/repos/${repo}/releases/latest`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.TIMEOUT_MS);

      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: {
            Accept: "application/vnd.github.v3+json",
            "User-Agent": "Daintree-Electron",
          },
        });

        if (response.status === 404) {
          throw new Error(`No releases found for ${repo}`);
        }

        if (response.status === 403) {
          const rateLimitRemaining = response.headers.get("X-RateLimit-Remaining");
          if (rateLimitRemaining === "0") {
            const resetTime = response.headers.get("X-RateLimit-Reset");
            throw new Error(
              `GitHub API rate limit exceeded. Resets at ${new Date(Number(resetTime) * 1000).toLocaleTimeString()}`
            );
          }
          throw new Error(`GitHub API access forbidden (status 403)`);
        }

        if (!response.ok) {
          throw new Error(`GitHub API returned ${response.status}`);
        }

        const data = await response.json();
        const tagName = data.tag_name;
        const parsed = this.parseVersion(tagName);
        if (!parsed) {
          throw new Error(`Could not parse version from tag: ${tagName}`);
        }
        return parsed;
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (error: any) {
      throw new Error(`Failed to fetch GitHub version for ${repo}: ${this.toErrorString(error)}`);
    }
  }

  private parseVersion(versionString: string): string | null {
    if (!versionString || typeof versionString !== "string") {
      return null;
    }

    const matched = this.matchVersion(versionString);
    if (matched) return matched;

    const coerced = semver.coerce(versionString, { includePrerelease: true });
    if (coerced) {
      return coerced.version;
    }

    return null;
  }

  /** A version the text actually spells out, without coercing a lone number into one. */
  private matchVersion(versionString: string): string | null {
    const cleanedDirect = semver.clean(versionString);
    if (cleanedDirect && semver.valid(cleanedDirect)) {
      return cleanedDirect;
    }

    const versionPatterns = [
      /v?(\d+\.\d+\.\d+(?:-[a-z0-9.-]+(?:\+[a-z0-9.-]+)?)?)/i,
      /version[:\s]+v?(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)/i,
      /(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)/,
    ];

    for (const pattern of versionPatterns) {
      const match = versionString.match(pattern);
      if (match && match[1]) {
        const cleaned = semver.clean(match[1]);
        if (cleaned && semver.valid(cleaned)) {
          return cleaned;
        }
      }
    }

    return null;
  }

  private isUpdateAvailable(
    installedVersion: string | null,
    latestVersion: string | null
  ): boolean {
    if (!installedVersion || !latestVersion) {
      return false;
    }

    if (!semver.prerelease(installedVersion) && semver.prerelease(latestVersion)) {
      return false;
    }

    try {
      return semver.gt(latestVersion, installedVersion);
    } catch {
      return false;
    }
  }
}

/** `Promise.allSettled` over `items`, with at most `limit` tasks running at once. */
async function settleWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await task(items[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
