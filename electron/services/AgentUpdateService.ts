import type { AgentConfig } from "../../shared/config/agentRegistry.js";
import { getEffectiveAgentConfig } from "../../shared/config/agentRegistry.js";
import { isBuiltInAgentId } from "../../shared/config/agentIds.js";
import type { AgentId } from "../../shared/types/agent.js";
import type {
  AgentUpdateOutcome,
  AgentUpdateOutcomeStatus,
  AgentUpdateRow,
  AgentUpdatesSnapshot,
} from "../../shared/types/ipc/agentUpdates.js";
import type {
  AgentCliDetail,
  AgentCliDetails,
  AgentUpdateSettings,
  AgentVersionInfo,
} from "../../shared/types/ipc/system.js";
import { isAgentLaunchable } from "../../shared/utils/agentAvailability.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import { createLogger } from "../utils/logger.js";
import { reserveAgentInstall, runUpdateCommand } from "./AgentInstallService.js";
import { agentOfCliTerminal, holdAgentLaunches } from "./agentUpdateHold.js";
import { resolveAgentUpdatePlan, type AgentUpdatePlan } from "./agentUpdateMethod.js";
import type { AgentVersionService } from "./AgentVersionService.js";
import type { CliAvailabilityService } from "./CliAvailabilityService.js";
import { events } from "./events.js";
import type { PtyClient } from "./PtyClient.js";

const logger = createLogger("main:AgentUpdateService");

/** Startup has better uses for the processes and requests a check makes. */
const FIRST_CHECK_DELAY_MS = 60_000;
const DUE_POLL_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** An agent starting or ending arrives as several events. */
const RUNNING_CHANGE_DEBOUNCE_MS = 400;
const RUNNING_RETRY_MS = 5_000;
const OUTPUT_TAIL_LENGTH = 2_000;

export interface AgentUpdateServiceDeps {
  /** Looked up per call: the services are built and replaced around this one. */
  getCli: () => Pick<
    CliAvailabilityService,
    "getSettledDetails" | "checkAvailability" | "refresh" | "getNativePaths"
  > | null;
  getVersions: () => Pick<
    AgentVersionService,
    "getVersions" | "getVersion" | "readVersionAt" | "invalidate"
  > | null;
  getPty: () => Pick<PtyClient, "getAllTerminalsWithCompletenessAsync"> | null;
  readSettings: () => AgentUpdateSettings;
  saveLastAutoCheck: (at: number) => void;
  /** Something a view shows changed; it reads {@link AgentUpdateService.list} again. */
  onChanged: () => void;
}

type HostTerminal = Awaited<
  ReturnType<PtyClient["getAllTerminalsWithCompletenessAsync"]>
>["terminals"][number];

interface CheckedVersion {
  info: AgentVersionInfo;
  /** The copy that was asked. Another copy's row never shows its answer. */
  path: string;
}

interface ResolvedCopy {
  path: string;
  plan: AgentUpdatePlan | null;
}

/**
 * Which installed agent CLIs are behind their latest release on this machine,
 * and updating one with the tool that installed it (#18599). One per process, so
 * every window and remote view shares its checks, its queue and its refusals.
 */
export class AgentUpdateService {
  private readonly checked = new Map<string, CheckedVersion>();
  /** Single-agent reads started, so an older or slower read can't undo one. */
  private readonly reads = new Map<string, number>();
  private checkedAt: number | null = null;
  private lastAttemptAt: number | null = null;
  private checkInFlight: Promise<void> | null = null;
  private readonly pending = new Set<string>();
  /** Updates run one at a time: two can share a prefix, or Homebrew's lock. */
  private queue: Promise<unknown> = Promise.resolve();
  private changeTimer: NodeJS.Timeout | undefined;
  private firstCheck: NodeJS.Timeout | undefined;
  private duePoll: NodeJS.Timeout | undefined;
  private readonly unsubscribes: Array<() => void> = [];

  constructor(private readonly deps: AgentUpdateServiceDeps) {}

  start(): void {
    const changed = () => this.runningMayHaveChanged(RUNNING_CHANGE_DEBOUNCE_MS);
    this.unsubscribes.push(
      events.on("agent:spawned", changed),
      events.on("agent:detected", changed),
      events.on("agent:exited", changed),
      events.on("agent:killed", changed),
      events.on("terminal:exited", changed),
      events.on("agent:state-changed", (payload) => {
        if (payload.state === "exited") changed();
      })
    );
    this.firstCheck = setTimeout(() => this.checkIfDue(), FIRST_CHECK_DELAY_MS);
    this.firstCheck.unref?.();
    this.duePoll = setInterval(() => this.checkIfDue(), DUE_POLL_MS);
    this.duePoll.unref?.();
  }

  dispose(): void {
    clearTimeout(this.firstCheck);
    clearInterval(this.duePoll);
    clearTimeout(this.changeTimer);
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
  }

  /**
   * The automatic check, when it's on and due. Results aren't kept across runs,
   * so each run of the app makes its first.
   */
  checkIfDue(): void {
    const settings = this.deps.readSettings();
    if (!settings.autoCheck) return;
    const last = this.lastAttemptAt;
    if (last !== null && Date.now() - last < settings.checkFrequencyHours * HOUR_MS) return;
    this.check().then(
      () => this.deps.saveLastAutoCheck(Date.now()),
      (error: unknown) => logger.warn("Automatic check failed", { error: String(error) })
    );
  }

  /** Compares every installed CLI with its latest release. Calls made meanwhile share it. */
  check(): Promise<void> {
    this.checkInFlight ??= this.runCheck().finally(() => {
      this.checkInFlight = null;
      this.deps.onChanged();
    });
    return this.checkInFlight;
  }

  private async runCheck(): Promise<void> {
    this.lastAttemptAt = Date.now();
    const cli = this.deps.getCli();
    const versions = this.deps.getVersions();
    if (!cli || !versions) throw new Error("Agent detection isn't available");
    // Once the in-flight check is recorded, so the list it prompts says so.
    queueMicrotask(() => this.deps.onChanged());
    const readsBefore = new Map(this.reads);
    const details = await this.launchDetails(cli);
    const infos = await versions.getVersions(true);
    for (const info of infos) {
      // Read on its own since this began, after an update or a change of copy.
      if (this.reads.get(info.agentId) !== readsBefore.get(info.agentId)) continue;
      const path = launchPathOf(details[info.agentId]);
      if (path) this.checked.set(info.agentId, { info, path });
      else this.checked.delete(info.agentId);
    }
    this.checkedAt = Date.now();
  }

  /** Asks one agent again, once a check has begun: its launching copy was changed. */
  async recheck(agentId: string): Promise<void> {
    if (this.checkedAt === null && !this.checkInFlight) return;
    await this.readAgain(agentId);
    this.deps.onChanged();
  }

  async list(): Promise<AgentUpdatesSnapshot> {
    const state = () => ({
      checkedAt: this.checkedAt,
      checking: this.checkInFlight !== null,
    });
    const cli = this.deps.getCli();
    if (!cli || this.checkedAt === null) return { rows: [], ...state() };
    const [details, running] = await Promise.all([this.launchDetails(cli), this.countRunning()]);
    if (running === null) this.runningMayHaveChanged(RUNNING_RETRY_MS);
    const rows = await Promise.all(
      Object.entries(details).map(async ([agentId, detail]): Promise<AgentUpdateRow | null> => {
        const copy = detail && (await this.resolveCopy(cli, agentId, detail));
        if (!copy) return null;
        const checked = this.checked.get(agentId);
        const info = checked?.path === copy.path ? checked.info : undefined;
        return {
          agentId: agentId as AgentId,
          path: copy.path,
          installedVersion: info?.installedVersion ?? null,
          latestVersion: info?.latestVersion ?? null,
          updateAvailable: info?.updateAvailable ?? false,
          ...(info?.error ? { problem: info.error } : {}),
          method: copy.plan?.method ?? null,
          command: copy.plan?.command ?? null,
          runnable: Boolean(copy.plan?.run),
          ...(copy.plan?.needsAdmin ? { needsAdmin: true as const } : {}),
          target: targetOf(copy, info?.installedVersion ?? null),
          runningPanes: running === null ? null : (running.get(agentId) ?? 0),
          updating: this.pending.has(agentId),
        };
      })
    );
    return {
      rows: rows.filter((row): row is AgentUpdateRow => row !== null),
      ...state(),
    };
  }

  /**
   * Updates the copy `target` names with the tool that installed it, unless a
   * pane is running the agent. Waits its turn behind other updates, and decides
   * everything again once it comes.
   */
  async run(agentId: string, target: string): Promise<AgentUpdateOutcome> {
    if (this.pending.has(agentId)) return refused("busy");
    this.pending.add(agentId);
    this.deps.onChanged();
    const turn = this.queue.then(() => this.runNow(agentId, target));
    this.queue = turn.catch(() => {});
    try {
      const outcome = await turn;
      // The row was out of date, so the next one shouldn't be.
      if (outcome.status === "changed") {
        await this.readAgain(agentId).catch((error: unknown) =>
          logger.warn("Couldn't read a changed agent's version", { error: String(error) })
        );
      }
      return outcome;
    } finally {
      this.pending.delete(agentId);
      this.deps.onChanged();
    }
  }

  private async runNow(agentId: string, target: string): Promise<AgentUpdateOutcome> {
    const cli = this.deps.getCli();
    const versions = this.deps.getVersions();
    if (!cli || !versions) throw new Error("Agent detection isn't available");
    const releaseInstall = reserveAgentInstall(agentId);
    if (!releaseInstall) return refused("busy");
    // Before anything is asked: a launch from here on is refused, so the count
    // below can't miss one that started while it was being taken.
    const releaseLaunches = holdAgentLaunches(agentId);
    let copyPath: string;
    let before: string | null;
    let exitCode: number | null;
    let output = "";
    try {
      const detail = (await this.launchDetails(cli))[agentId as AgentId];
      const copy = detail && (await this.resolveCopy(cli, agentId, detail));
      if (!copy) return refused("changed");
      copyPath = copy.path;
      // Read now, not taken from the row: another window's update, or the CLI's
      // own, may have been first.
      before = await versions.readVersionAt(agentId, copyPath);
      if (targetOf(copy, before) !== target) return refused("changed");
      if (!copy.plan?.run) return refused("manual");
      const running = await this.countRunning();
      if (running === null) return refused("in-use-unknown");
      if ((running.get(agentId) ?? 0) > 0) return refused("in-use");
      ({ exitCode } = await runUpdateCommand(copy.plan.run, (chunk) => {
        output = (output + chunk).slice(-OUTPUT_TAIL_LENGTH);
      }));
    } finally {
      releaseLaunches();
      releaseInstall();
    }

    // The update has already happened or failed, whatever these say.
    try {
      await cli.refresh();
      await this.readAgain(agentId);
    } catch (error) {
      logger.warn("Couldn't read an agent's version after its update", {
        agentId,
        error: formatErrorMessage(error, "unknown"),
      });
    }
    const after = await versions.readVersionAt(agentId, copyPath).catch(() => null);
    if (exitCode !== 0) {
      return {
        status: "failed",
        installedVersion: after,
        output: output.trim(),
      };
    }
    if (after === null) return { status: "unverified", installedVersion: null };
    return {
      status: after === before ? "unchanged" : "updated",
      installedVersion: after,
    };
  }

  private async readAgain(agentId: string): Promise<void> {
    const cli = this.deps.getCli();
    const versions = this.deps.getVersions();
    if (!cli || !versions) return;
    const read = (this.reads.get(agentId) ?? 0) + 1;
    this.reads.set(agentId, read);
    versions.invalidate(agentId);
    const path = launchPathOf((await this.launchDetails(cli))[agentId as AgentId]);
    const info = await versions.getVersion(agentId as AgentId, true);
    if (this.reads.get(agentId) !== read) return;
    if (path) this.checked.set(agentId, { info, path });
    else this.checked.delete(agentId);
  }

  private async launchDetails(
    cli: NonNullable<ReturnType<AgentUpdateServiceDeps["getCli"]>>
  ): Promise<AgentCliDetails> {
    const details = await cli.getSettledDetails();
    if (details) return details;
    await cli.checkAvailability();
    return (await cli.getSettledDetails()) ?? {};
  }

  private async resolveCopy(
    cli: NonNullable<ReturnType<AgentUpdateServiceDeps["getCli"]>>,
    agentId: string,
    detail: AgentCliDetail
  ): Promise<ResolvedCopy | null> {
    const path = launchPathOf(detail);
    const config: AgentConfig | undefined = getEffectiveAgentConfig(agentId);
    if (!path || !config) return null;
    // A plugin or user entry names its own packages, and Daintree only runs or
    // suggests commands for the agents it ships.
    const plan = isBuiltInAgentId(agentId)
      ? await resolveAgentUpdatePlan(config, path, cli.getNativePaths(config))
      : null;
    return { path, plan };
  }

  /**
   * Panes with each agent's process in them, whichever project or window they
   * are in, the Assistant's and trashed ones included. Null unless every host
   * answered: an empty answer from one that didn't would read as nobody running.
   */
  private async countRunning(): Promise<Map<string, number> | null> {
    const pty = this.deps.getPty();
    if (!pty) return null;
    try {
      const { terminals, degraded, shardsTotal } = await pty.getAllTerminalsWithCompletenessAsync();
      if (degraded || shardsTotal === 0) return null;
      const counts = new Map<string, number>();
      for (const terminal of terminals) {
        const agentId = liveAgentOf(terminal);
        if (agentId) counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
      }
      return counts;
    } catch {
      return null;
    }
  }

  private runningMayHaveChanged(delayMs: number): void {
    if (this.changeTimer) return;
    if (![...this.checked.values()].some(({ info }) => info.updateAvailable)) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      this.deps.onChanged();
    }, delayMs);
    this.changeTimer.unref?.();
  }
}

function refused(status: AgentUpdateOutcomeStatus): AgentUpdateOutcome {
  return { status, installedVersion: null };
}

function targetOf({ path, plan }: ResolvedCopy, version: string | null): string | null {
  return plan && JSON.stringify([path, plan.command, version]);
}

function launchPathOf(detail: AgentCliDetail | undefined): string | null {
  return detail && isAgentLaunchable(detail.state) ? (detail.resolvedPath ?? null) : null;
}

/** By process, not by how busy it looks: a waiting agent still has its CLI open. */
function liveAgentOf(terminal: HostTerminal): string | undefined {
  if (!terminal.hasPty) return undefined;
  return (
    terminal.detectedAgentId ??
    (terminal.agentState !== "exited" ? terminal.launchAgentId : undefined) ??
    agentOfCliTerminal(terminal.id)
  );
}
