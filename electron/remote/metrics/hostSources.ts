import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import type { AgentId } from "../../../shared/types/agent.js";
import type { DriveLeaseHolder, HostDriverObservation } from "../../../shared/types/remoteHosts.js";
import { getAgentAvailabilityStore } from "../../services/AgentAvailabilityStore.js";
import { peekDriveLeaseService } from "../../services/DriveLeaseService.js";
import { loadedHelpSessionService } from "../../services/helpSessionRuntime.js";
import { projectStore } from "../../services/ProjectStore.js";
import { scratchStore } from "../../services/ScratchStore.js";
import type { PtyClient } from "../../services/PtyClient.js";
import { getSharedTerminalSnapshot } from "../../services/sharedTerminalSnapshot.js";
import { classifyRun, computeProjectAgentCounts } from "../../services/projectAgentCounts.js";
import { canopyRefinementFor } from "../../services/canopy/canopyRefinementSource.js";
import { decisionAttentionFor } from "../../services/runAnswerAttentionSource.js";
import { isDecisionsNeed } from "../../../shared/utils/fleetBands.js";
import {
  getAgentVersionService,
  getCliAvailabilityServiceRef,
  getPtyClient,
  getResourceProfileService,
  getRunAttentionServiceRef,
  getRunHandBackServiceRef,
  getWorkspaceClientRef,
} from "../../window/serviceRefs.js";
import { executableForSpawn } from "../../utils/windowsExecutable.js";
import { readSystemMemorySnapshot } from "../../utils/systemMemory.js";
import { getSanitizedProcessEnv } from "../../utils/gitEnv.js";
import { createForgeObserver } from "./hostForges.js";
import { nameLeases } from "./driverObservations.js";
import { DriveLeaseHolderSchema } from "../link/schemas.js";
import { getRemoteService } from "../runtime.js";
import { peekAgentUsageWatch } from "../../services/agentUsage/AgentUsageWatch.js";
import type { HostSampleSources, ObservedAgents, SampleReaders } from "./sampler.js";

type ProjectInventory = ReturnType<typeof projectStore.getProjectInventory>;

const COMMAND_TIMEOUT_MS = 2_000;
const WORKTREE_COUNT_TTL_MS = 30_000;
const AGENT_CLIS_TTL_MS = 10 * 60_000;

function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true, env },
      (error, stdout) => resolve(error ? null : String(stdout))
    );
  });
}

async function readText(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function listDir(path: string): Promise<string[]> {
  try {
    return await fs.readdir(path);
  } catch {
    return [];
  }
}

/** Projects with a live workspace on this host: what "open" means here. */
export function openProjects(projects: ProjectInventory = projectStore.getProjectInventory()) {
  return projects.filter(
    (project) => project.status === "active" || project.status === "background"
  );
}

/**
 * What this host's agents are doing, as its FSM observed them, and what they
 * ask of the user, as its fleet bands them: the same per-project tallies the
 * project switcher shows, summed across projects. Observed idle counts agent
 * runs that are idle or finished.
 *
 * Null when the terminals can't all be seen — no PTY client, or a shard that
 * didn't answer. The updater's restart guard reads these counts, and a tally
 * missing a shard would read a busy host as idle.
 *
 * With no options it reads everything fresh, as that guard needs. The summary
 * passes the sample's project list and the pollers' shared terminal read.
 */
export async function observeAgents(
  options: {
    projectIds?: readonly string[];
    readTerminals?: (
      pty: PtyClient
    ) => ReturnType<PtyClient["getAllTerminalsWithCompletenessAsync"]>;
  } = {}
): Promise<ObservedAgents | null> {
  const pty = getPtyClient();
  if (!pty) return null;
  const projectIds = [
    ...(options.projectIds ?? projectStore.getProjectInventory().map((p) => p.id)),
    ...scratchStore.getAllScratches().map((s) => s.id),
  ];
  const { terminals, degraded } = await (options.readTerminals
    ? options.readTerminals(pty)
    : pty.getAllTerminalsWithCompletenessAsync());
  if (degraded) return null;

  const availability = getAgentAvailabilityStore();
  const known = new Set(projectIds);
  // The same sources the switcher's counts read, so a host's summary and its
  // own panes agree about who needs the user (#16058).
  const handBacks = getRunHandBackServiceRef();
  const shelves = getRunAttentionServiceRef();
  const parked = shelves?.getAll();
  const snoozed = shelves?.getActiveSnoozes();
  let working = 0;
  let waiting = 0;
  let idle = 0;
  // Agents at work that Decisions puts in Needs you: counted as asking below,
  // but in none of the settled states that count is taken from.
  let askingAtWork = 0;
  for (const terminal of terminals) {
    if (!terminal.projectId || !known.has(terminal.projectId)) continue;
    if (classifyRun(terminal, (id) => availability.isHelpTerminal(id)) !== null) continue;
    const state = terminal.agentState;
    if (state === "working") working += 1;
    else if (state === "waiting") waiting += 1;
    else if (state === "idle" || state === "completed") idle += 1;
    if (
      (state === "working" || state === "directing") &&
      terminal.id !== undefined &&
      parked?.has(terminal.id) !== true &&
      snoozed?.has(terminal.id) !== true &&
      isDecisionsNeed({
        agentState: state,
        waitingReason: terminal.waitingReason,
        ...decisionAttentionFor(terminal.id),
      })
    ) {
      askingAtWork += 1;
    }
  }
  const counts = computeProjectAgentCounts(
    projectIds,
    terminals,
    undefined,
    snoozed,
    // As the switcher reads them: an unloaded session service has no panel or lane.
    (id) => loadedHelpSessionService()?.isPanelVisible(id) ?? false,
    (terminalId) => loadedHelpSessionService()?.getSlotForTerminal(terminalId) ?? null,
    handBacks ? (id, spawnedAt) => handBacks.getRecord(id, spawnedAt) : undefined,
    parked,
    canopyRefinementFor,
    handBacks ? (id, spawnedAt) => handBacks.getWait(id, spawnedAt) : undefined,
    decisionAttentionFor
  );
  let asking = 0;
  let blocked = 0;
  for (const entry of counts.values()) {
    asking += entry.waiting - entry.blocked;
    blocked += entry.blocked;
  }
  // Every run counted as asking or blocked is an idle, finished or waiting one,
  // or an agent at work with a Decisions question, so the rest of the idle,
  // finished and waiting ones are the host's settled runs: a prompt nothing
  // puts in Needs you among them.
  const settled = Math.max(0, idle + waiting - (asking - askingAtWork) - blocked);
  return { working, waiting, idle, attention: { waiting: asking, blocked, idle: settled } };
}

/**
 * Worktrees across the open projects, or null when any project's workspace
 * couldn't answer: a partial sum would read as fewer worktrees than there are.
 */
/** Working trees git lists for the repository at `path`, its main one included; null when git can't say. */
async function gitWorktreeCount(path: string): Promise<number | null> {
  const git = executableForSpawn("git");
  // An inherited GIT_DIR would override -C and count another repository.
  const out = await runCommand(
    git,
    ["-C", path, "worktree", "list", "--porcelain"],
    getSanitizedProcessEnv()
  );
  if (out === null) return null;
  const entries = out.split("\n\n").filter((entry) => entry.startsWith("worktree "));
  // A bare main repository has no working tree of its own.
  return entries.filter((entry) => !/^bare$/m.test(entry)).length;
}

async function countWorktrees(
  projects: ReadonlyArray<{ id: string; path: string }>
): Promise<number | null> {
  const client = getWorkspaceClientRef();
  if (!client) return null;
  try {
    const results = await Promise.all(
      projects.map((project) => client.getAllStatesForProjectResultAsync(project.path, project.id))
    );
    let count = 0;
    for (const [index, result] of results.entries()) {
      if (result.status === "ok") {
        count += result.states.length;
        continue;
      }
      // A project nobody has opened since the host started has no workspace
      // to ask (a windowless host's usual case): git itself can count it.
      if (result.reason !== "project-unavailable") return null;
      const listed = await gitWorktreeCount(projects[index]!.path);
      if (listed === null) return null;
      count += listed;
    }
    return count;
  } catch {
    return null;
  }
}

/**
 * Each of this host's projects someone drives, newest control first, and
 * whether its holder is there. Read without settling any lease, so it adds no
 * moves or grace to what {@link currentDriver}'s reads already do.
 */
function currentDrivers(
  projects: () => ProjectInventory = () => projectStore.getProjectInventory()
): HostDriverObservation[] {
  const lease = peekDriveLeaseService();
  if (!lease) return [];
  const names = new Map(projects().map((project) => [project.id, project.name]));
  return nameLeases(
    lease.snapshotLeases().filter((observation) => names.has(observation.projectId)),
    (projectId) => names.get(projectId) ?? null
  );
}

/**
 * The most recent holder across this host's projects, when anyone drives one.
 * One a Shell's schema would refuse (an id from a reservation file longer than
 * the link carries) is passed over, or the whole summary would be.
 */
function currentDriver(
  projects: () => ProjectInventory = () => projectStore.getProjectInventory()
): DriveLeaseHolder | null {
  const lease = peekDriveLeaseService();
  if (!lease) return null;
  let latest: DriveLeaseHolder | null = null;
  for (const project of projects()) {
    const holder = lease.getHolder(project.id);
    if (!holder || !DriveLeaseHolderSchema.safeParse(holder).success) continue;
    if (!latest || holder.acquiredAt > latest.acquiredAt) latest = holder;
  }
  return latest;
}

/** Which projects, at which roots, a worktree count covers; order and status aside. */
function membershipKey(projects: ReadonlyArray<{ id: string; path: string }>): string {
  return projects
    .map((project) => JSON.stringify([project.id, project.path]))
    .sort()
    .join("\n");
}

/** The sources a real host samples from. Slow reads are cached so the 5 s tick stays cheap. */
type MachineReaders = Pick<
  HostSampleSources,
  | "platform"
  | "cpus"
  | "totalmem"
  | "systemMemorySnapshot"
  | "loadavg"
  | "readText"
  | "run"
  | "listDir"
  | "thermalState"
  | "now"
>;

/** What the operating system says of this machine, and nothing a service of Daintree's holds. */
function machineReaders(now: () => number): MachineReaders {
  const platform: HostSampleSources["platform"] =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  return {
    platform,
    cpus: () => os.cpus().map((cpu) => cpu.times),
    totalmem: () => os.totalmem(),
    systemMemorySnapshot: () => readSystemMemorySnapshot(),
    loadavg: () => os.loadavg(),
    readText,
    run: runCommand,
    listDir,
    thermalState() {
      if (platform !== "darwin") return null;
      const state = getResourceProfileService()?.getSnapshot().thermalState;
      return state && state !== "unknown" ? state : null;
    },
    now,
  };
}

/**
 * This machine's capacity alone, for a reading an assistant asked for
 * (#18475): its agents, projects, CLIs and forges are unknown rather than
 * read, so the reading asks no service, git, network or agent CLI.
 */
export function createCapacitySampleSources(now: () => number = Date.now): HostSampleSources {
  return {
    ...machineReaders(now),
    agents: async () => null,
    projects: async () => ({ projectCount: null, worktreeCount: null }),
    driver: () => null,
    agentClis: async () => [],
  };
}

export function createHostSampleSources(now: () => number = Date.now): HostSampleSources {
  let worktrees: { key: string; count: number; at: number } | null = null;
  let clis: { list: Array<{ agentId: string; version: string | null }>; at: number } | null = null;
  const forges = createForgeObserver(now);

  async function projectsSample(open: ProjectInventory) {
    if (open.length === 0) return { projectCount: 0, worktreeCount: 0 };
    // A count answers only for the projects it covered (#17813): a close, a
    // swap or a moved root since then would mix two inventories.
    const key = membershipKey(open);
    if (!worktrees || worktrees.key !== key || now() - worktrees.at > WORKTREE_COUNT_TTL_MS) {
      const count = await countWorktrees(open);
      // An incomplete count is unknown, and isn't cached: the next sample asks again.
      if (count === null) return { projectCount: open.length, worktreeCount: null };
      worktrees = { key, count, at: now() };
    }
    return { projectCount: open.length, worktreeCount: worktrees.count };
  }

  return {
    ...machineReaders(now),
    agents: () => observeAgents({ readTerminals: getSharedTerminalSnapshot }),
    projects: () => projectsSample(openProjects()),
    driver: () => currentDriver(),
    drivers: () => currentDrivers(),
    beginSample(): SampleReaders {
      // One project list per sample, failure included: a store that threw for
      // one reader is unknown to all three, and the next sample asks again.
      let read: { projects: ProjectInventory } | { error: unknown } | null = null;
      const inventory = (): ProjectInventory => {
        if (!read) {
          try {
            read = { projects: projectStore.getProjectInventory() };
          } catch (error) {
            read = { error };
          }
        }
        if ("error" in read) throw read.error;
        return read.projects;
      };
      return {
        agents: async () =>
          observeAgents({
            projectIds: inventory().map((p) => p.id),
            readTerminals: getSharedTerminalSnapshot,
          }),
        projects: async () => projectsSample(openProjects(inventory())),
        driver: () => currentDriver(inventory),
        drivers: () => currentDrivers(inventory),
      };
    },
    async agentClis() {
      if (clis && now() - clis.at < AGENT_CLIS_TTL_MS) return clis.list;
      const service = getCliAvailabilityServiceRef();
      const availability = service?.getAvailability();
      const versions = getAgentVersionService();
      if (!availability) {
        // Nothing has checked yet: a windowless host has no view to ask, so
        // this asks, and the next sample lists what it found.
        void service?.checkAvailability().catch(() => {});
        return clis?.list ?? [];
      }
      const installed = (Object.entries(availability) as Array<[AgentId, string]>)
        .filter(([, state]) => state !== "missing")
        .map(([agentId]) => agentId);
      const list = await Promise.all(
        installed.map(async (agentId) => {
          try {
            const info = await versions?.getVersion(agentId);
            return { agentId, version: info?.installedVersion ?? null };
          } catch {
            return { agentId, version: null };
          }
        })
      );
      clis = { list, at: now() };
      return list;
    },
    forges,
    // What the watch already holds: a sample never builds it or waits on a read.
    agentUsage: () => peekAgentUsageWatch()?.latest() ?? null,
    // Looked up on every sample: the loop can outlive one listener and predate the next.
    idle: () => {
      const observation = getRemoteService("hostIdle")?.observation() ?? null;
      if (!observation) return observation;
      const keeper = getRemoteService("machineKeeper");
      const guest = getRemoteService("guestPowerOff");
      if (
        keeper?.stopsWhenIdle(observation.idleEndsAt) !== true &&
        guest?.stopsWhenIdle() !== true
      ) {
        return observation;
      }
      return { ...observation, stopsWhenIdle: true };
    },
  };
}
