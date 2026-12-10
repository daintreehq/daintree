/**
 * The tightest usage window of each agent's accounts that have an agent
 * running on this machine now (#17318), for the sidebar's readout and for this
 * host's summary to the Shells attached to it.
 *
 * Runs only while something wants it: a visible window, or a Shell attached to
 * this machine as a host. Codex is asked at most once per home every five
 * minutes, and only for homes an agent runs in, through the quota service's
 * own cache and queue; one timer here serves every window. Antigravity keeps
 * one account per machine, so `agy usage --json` is asked on the same cadence
 * while any Antigravity agent runs here, and never otherwise (#18414). Claude
 * Code is never asked anything: its readings are what its panes printed,
 * joined to the folders of the panes running now.
 */

import type {
  AgentUsageReading,
  AntigravityAgentUsageReading,
} from "../../../shared/types/ipc/agentUsage.js";
import type { ClaudeUsageAccount } from "../../../shared/types/ipc/agentQuota.js";
import {
  AGENT_USAGE_CODEX_READ_INTERVAL_MS,
  agentUsageShownUntil,
  agentUsageWithSuccessors,
  boundAgentUsageAccountNames,
} from "../../../shared/utils/agentUsage.js";
import type { CodexHomeQuota } from "../codex/CodexQuotaService.js";
import type { AntigravityQuotaAnswer } from "../antigravity/AntigravityQuotaService.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("main:agentUsage");

/** How often membership and Claude readings are looked at again while wanted. */
export const AGENT_USAGE_TICK_MS = 60_000;

/** The folders the live Codex and Claude Code agents launched on, and whether Antigravity runs. */
export interface LiveAgentFolders {
  /**
   * False when a pty host didn't answer: an account may be running unseen,
   * so the machine's tightest window can't be told.
   */
  complete: boolean;
  codexHomes: string[];
  claudeConfigDirs: string[];
  /** Some live pane runs Antigravity, whose one account is the machine's. */
  antigravity?: boolean;
}

export interface AgentUsageWatchDeps {
  /** `fresh` asks the pty hosts now rather than joining a read up to a second old. */
  listLiveAgents(fresh?: boolean): Promise<LiveAgentFolders | null>;
  canonicalCodexHome(home: string): Promise<string>;
  /** The key `readClaudeAccounts` groups a folder's readings under. */
  claudeAccountKey(configDir: string): Promise<string>;
  /**
   * Canonical home key to the home as a pane's env named it. A read still
   * queued when `stillWanted` turns false never starts, and is left out.
   */
  readCodexHomes(
    homes: ReadonlyMap<string, string>,
    stillWanted: () => boolean
  ): Promise<CodexHomeQuota[]>;
  readClaudeAccounts(): Promise<ClaudeUsageAccount[]>;
  /**
   * Null when `stillWanted` answered false before agy started: never asked.
   * It is asked again just before the spawn.
   */
  readAntigravity?(stillWanted: () => Promise<boolean>): Promise<AntigravityQuotaAnswer | null>;
  /** The names the user gave this host's Codex and Claude Code default logins (#17080). */
  readDefaultLoginNames?(): Promise<DefaultLoginNames>;
  now(): number;
  /** Elapsed time for the Codex cadence, which a wall-clock correction mustn't stretch or shrink. */
  monotonic(): number;
  tickMs?: number;
  codexIntervalMs?: number;
}

export interface DefaultLoginNames {
  codex?: string;
  claude?: string;
}

type Listener = (readings: AgentUsageReading[]) => void;

/** The terminal shape the inventory reports, as far as the watch reads it. */
export interface LiveAgentTerminal {
  hasPty?: boolean;
  isExited?: boolean;
  isTrashed?: boolean;
  detectedAgentId?: string;
  launchAgentId?: string;
  everDetectedAgent?: boolean;
  /** Agent sessions that took over the pane after an earlier one exited. */
  agentIncarnation?: number;
  codexHome?: string;
  claudeConfigDir?: string;
}

export type LiveUsageAgent = "codex" | "claude" | "antigravity";

/**
 * The agent Daintree launched in a terminal, while it runs there: detected
 * as that agent, or not yet seen by detection. Only a launch's own env is
 * known to be the agent's; one typed into a shell can name another folder on
 * its own command line, so it is never taken for any account. One detected
 * before and gone since has exited. A trashed pane isn't running for anyone.
 * Antigravity has no folder to name, so a pane counts once detection sees agy
 * running in it, however it started; a launch alone asks agy nothing, since
 * reading its quota starts a process.
 */
export function liveAgentOf(terminal: LiveAgentTerminal): LiveUsageAgent | null {
  if (terminal.hasPty === false || terminal.isExited === true || terminal.isTrashed === true) {
    return null;
  }
  if (terminal.detectedAgentId === "antigravity") return "antigravity";
  const launched = terminal.launchAgentId;
  if (launched !== "codex" && launched !== "claude") return null;
  // One run again in the shell the launched session left can name another folder too.
  if ((terminal.agentIncarnation ?? 0) > 0) return null;
  if (terminal.detectedAgentId !== undefined) {
    return terminal.detectedAgentId === launched ? launched : null;
  }
  return terminal.everDetectedAgent ? null : launched;
}

/** The folders of every live Codex and Claude Code agent in an inventory. */
export function liveAgentFolders(
  terminals: readonly LiveAgentTerminal[],
  complete: boolean
): LiveAgentFolders {
  const codexHomes = new Set<string>();
  const claudeConfigDirs = new Set<string>();
  let antigravity = false;
  for (const terminal of terminals) {
    const agent = liveAgentOf(terminal);
    if (agent === "antigravity") antigravity = true;
    // A folder that couldn't be resolved is never taken for any account's.
    if (agent === "codex" && terminal.codexHome) codexHomes.add(terminal.codexHome);
    if (agent === "claude" && terminal.claudeConfigDir) {
      claudeConfigDirs.add(terminal.claudeConfigDir);
    }
  }
  return {
    complete,
    codexHomes: [...codexHomes],
    claudeConfigDirs: [...claudeConfigDirs],
    antigravity,
  };
}

function codexReadings(quota: CodexHomeQuota, defaultLoginName?: string): AgentUsageReading[] {
  if (quota.result.status !== "ok") return [];
  const { windows, fetchedAt } = quota.result;
  const accountNames = boundAgentUsageAccountNames(
    quota.accountNames.length > 0 ? quota.accountNames : quota.presetNames
  );
  return windows.map((window) => ({
    agentId: "codex",
    accountNames,
    isDefault: quota.isDefault,
    ...(quota.isDefault && defaultLoginName && { defaultLoginName }),
    windowDurationMins: window.windowDurationMins,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    observedAt: fetchedAt,
  }));
}

function claudeReadings(
  account: ClaudeUsageAccount,
  defaultLoginName?: string
): AgentUsageReading[] {
  const accountNames = boundAgentUsageAccountNames(account.accountNames);
  const isDefault = account.kind === "default";
  return account.readings.map((reading) => ({
    agentId: "claude",
    accountNames,
    isDefault,
    ...(isDefault && defaultLoginName && { defaultLoginName }),
    window: reading.window,
    statement: reading.statement,
    usedPercent: reading.usedPercent,
    resetsAt: reading.resetsAt,
    observedAt: reading.observedAt,
  }));
}

function antigravityReading(answer: AntigravityQuotaAnswer): AntigravityAgentUsageReading {
  return {
    agentId: "antigravity",
    accountNames: [],
    isDefault: true,
    resetsAt: null,
    observedAt: answer.observedAt,
    quota: answer.quota,
  };
}

export class AgentUsageWatch {
  private demand = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  /** Bumped on every stop, so a tick that outlived its demand publishes nothing. */
  private generation = 0;
  private latestReadings: AgentUsageReading[] = [];
  private latestKey = "[]";
  private readonly listeners = new Set<Listener>();
  /**
   * Per active home: the last answer, or the last good one when a read fails.
   * Kept across stops beside `codexAskedAt`, so a window shown again within
   * the cadence shows the reading it already had rather than none.
   */
  private readonly codexByHome = new Map<string, CodexHomeQuota>();
  /** Per home, when it was last asked. Kept across stops, so hiding and showing a window can't beat the cadence. */
  private readonly codexAskedAt = new Map<string, number>();
  /**
   * agy's last answer, failed or not: a failure says so rather than showing a
   * figure from before it. Kept across stops beside `antigravityAskedAt`.
   */
  private antigravity: AntigravityQuotaAnswer | null = null;
  /** When agy was last asked; kept across stops, so hiding and showing can't beat the cadence. */
  private antigravityAskedAt: number | null = null;
  /** A read still running, perhaps for a stopped watch: never a second agy beside it. */
  private antigravityInFlight = false;
  /** Bumped when tracking goes off, so a read from before then keeps nothing (#17981). */
  private trackingEpoch = 0;

  constructor(private readonly deps: AgentUsageWatchDeps) {}

  /** Want readings until the returned release is called. Idempotent per call. */
  acquire(): () => void {
    this.demand++;
    if (this.demand === 1) this.start();
    let released = false;
    return () => {
      // A release after `dispose` has nothing left to give back.
      if (released || this.demand === 0) return;
      released = true;
      this.demand--;
      if (this.demand === 0) this.stop();
    };
  }

  /** Per agent the tightest reading and what follows its reset; empty while nothing wants them. */
  latest(): AgentUsageReading[] {
    return this.latestReadings;
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Tracking was turned off on this machine (#17981): what Codex answered
   * before is forgotten with when it was asked, so turning it back on reads
   * afresh rather than showing, or falling back to, an answer from before.
   * The quota service's own short cache still bounds a quick off and on.
   */
  trackingTurnedOff(): void {
    this.trackingEpoch++;
    this.codexByHome.clear();
    this.codexAskedAt.clear();
    this.antigravity = null;
    this.antigravityAskedAt = null;
  }

  dispose(): void {
    this.demand = 0;
    this.stop();
    this.listeners.clear();
  }

  private start(): void {
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? AGENT_USAGE_TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  private stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.resetTimer !== null) clearTimeout(this.resetTimer);
    this.resetTimer = null;
    this.generation++;
    this.running = false;
    this.again = false;
    this.publish([]);
  }

  private async tick(): Promise<void> {
    // A look asked for during a slow one runs once after it, never beside it.
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    const generation = this.generation;
    try {
      await this.refresh(generation);
    } catch (error) {
      logger.warn("Couldn't refresh agent usage", { error });
    } finally {
      if (generation === this.generation) {
        this.running = false;
        if (this.again) {
          this.again = false;
          void this.tick();
        }
      }
    }
  }

  /**
   * Live agents' folders, Codex homes by canonical key; null when nothing can
   * be seen, or when a pty host didn't answer and some may be unseen.
   */
  private async readLive(): Promise<{
    codexHomes: Map<string, string>;
    claudeDirs: string[];
    antigravity: boolean;
  } | null> {
    const live = await this.deps.listLiveAgents();
    if (!live?.complete) return null;
    const keys = await Promise.all(
      live.codexHomes.map((home) => this.deps.canonicalCodexHome(home))
    );
    const codexHomes = new Map<string, string>();
    keys.forEach((key, index) => {
      if (!codexHomes.has(key)) codexHomes.set(key, live.codexHomes[index]!);
    });
    return {
      codexHomes,
      claudeDirs: live.claudeConfigDirs,
      antigravity: live.antigravity === true,
    };
  }

  private async refresh(generation: number): Promise<void> {
    const epoch = this.trackingEpoch;
    let live = await this.readLive();
    if (generation !== this.generation) return;
    if (!live) {
      // An account may be running unseen: the machine's tightest window is unknown.
      this.publish([]);
      return;
    }

    const interval = this.deps.codexIntervalMs ?? AGENT_USAGE_CODEX_READ_INTERVAL_MS;
    const askedBefore = this.deps.monotonic() - interval;
    for (const [home, at] of this.codexAskedAt) {
      if (at > askedBefore) continue;
      this.codexAskedAt.delete(home);
      // An agent back in a home within the cadence finds its reading still here.
      if (!live.codexHomes.has(home)) this.codexByHome.delete(home);
    }
    if (this.antigravityAskedAt !== null && this.antigravityAskedAt <= askedBefore) {
      this.antigravityAskedAt = null;
      // An agent back within the cadence finds the reading still here.
      if (!live.antigravity) this.antigravity = null;
    }
    const due = [...live.codexHomes.keys()].filter((home) => !this.codexAskedAt.has(home));
    for (const [index, home] of due.entries()) {
      if (index > 0) {
        // Each read waits its turn behind the last: a home whose agent left
        // meanwhile isn't asked about, and stays due for when one returns.
        live = await this.readLive();
        if (generation !== this.generation) return;
        if (!live) return this.publish([]);
        if (!live.codexHomes.has(home)) continue;
      }
      this.codexAskedAt.set(home, this.deps.monotonic());
      const answers = await this.deps.readCodexHomes(
        new Map([[home, live.codexHomes.get(home)!]]),
        () => generation === this.generation
      );
      // Tracking went off meanwhile: what was read before then isn't kept.
      if (epoch !== this.trackingEpoch) return;
      // Kept even when the watch stopped meanwhile: the read was made and counted.
      for (const answer of answers) {
        const kept = this.codexByHome.get(answer.homeKey);
        // A failed read keeps the last good one, whose age then says how old it is.
        if (answer.result.status !== "ok" && kept?.result.status === "ok") continue;
        this.codexByHome.set(answer.homeKey, answer);
      }
      if (generation !== this.generation) {
        // A read dropped before it started was never asked, so it isn't due later.
        if (answers.length === 0) this.codexAskedAt.delete(home);
        // Wanted again since: the look that skipped this read as asked shows its answer.
        if (this.demand > 0) void this.tick();
        return;
      }
    }
    let asked = due.length > 0;
    if (
      this.deps.readAntigravity &&
      live.antigravity &&
      this.antigravityAskedAt === null &&
      !this.antigravityInFlight
    ) {
      if (asked) {
        // Still running after the Codex reads, or it isn't asked about.
        live = await this.readLive();
        if (generation !== this.generation) return;
        if (!live) return this.publish([]);
      }
      if (live.antigravity) {
        asked = true;
        this.antigravityAskedAt = this.deps.monotonic();
        this.antigravityInFlight = true;
        let answer: AntigravityQuotaAnswer | null;
        try {
          // Wanted, and agy still running here, as the spawn is about to happen.
          answer = await this.deps.readAntigravity(async () => {
            if (generation !== this.generation || epoch !== this.trackingEpoch) return false;
            const now = await this.deps.listLiveAgents(true).catch(() => null);
            if (generation !== this.generation || epoch !== this.trackingEpoch) return false;
            if (!now?.complete || now.antigravity !== true) return false;
            // The cadence runs from when agy starts, not from when the read was queued.
            this.antigravityAskedAt = this.deps.monotonic();
            return true;
          });
        } finally {
          this.antigravityInFlight = false;
        }
        if (epoch !== this.trackingEpoch) return;
        // Kept even when the watch stopped meanwhile: the read was made and counted.
        if (answer) this.antigravity = answer;
        if (generation !== this.generation) {
          if (!answer) this.antigravityAskedAt = null;
          if (this.demand > 0) void this.tick();
          return;
        }
        // Not started, as the last agent left meanwhile: due again when one returns.
        if (!answer) this.antigravityAskedAt = null;
      }
    }
    if (asked) {
      // Membership as it stands after the reads, not as it stood before them.
      live = await this.readLive();
      if (generation !== this.generation) return;
      if (!live) return this.publish([]);
    }
    const codexHomes = live.codexHomes;

    const claudeKeys = new Set(
      await Promise.all(live.claudeDirs.map((dir) => this.deps.claudeAccountKey(dir)))
    );
    if (generation !== this.generation) return;
    const claudeAccounts = claudeKeys.size > 0 ? await this.deps.readClaudeAccounts() : [];
    if (generation !== this.generation) return;
    // Read on every tick, apart from Codex's cached quota, so a rename shows
    // without asking Codex again. A failed read only leaves the readings unnamed.
    const names: DefaultLoginNames =
      (await this.deps.readDefaultLoginNames?.().catch((error: unknown) => {
        logger.warn("Couldn't read the default login names", { error });
        return undefined;
      })) ?? {};
    if (generation !== this.generation) return;

    const readings = [
      ...[...this.codexByHome.entries()]
        .filter(([home]) => codexHomes.has(home))
        .flatMap(([, quota]) => codexReadings(quota, names.codex)),
      ...claudeAccounts
        .filter((account) => account.kind !== "unknown" && claudeKeys.has(account.key))
        .flatMap((account) => claudeReadings(account, names.claude)),
      ...(live.antigravity && this.antigravity ? [antigravityReading(this.antigravity)] : []),
    ];
    const now = this.deps.now();
    const shown = agentUsageWithSuccessors(readings, now);
    this.publish(shown);
    // A listener that released the last hold during publish stopped the watch.
    if (generation !== this.generation) return;
    this.wakeAtNextReset(shown, now);
  }

  /** The runner-up shows as a window resets or ages out, not up to a tick later. */
  private wakeAtNextReset(shown: readonly AgentUsageReading[], now: number): void {
    if (this.resetTimer !== null) clearTimeout(this.resetTimer);
    this.resetTimer = null;
    const next = Math.min(
      ...shown.flatMap((reading) => {
        const until = agentUsageShownUntil(reading);
        return until > now ? [until] : [];
      })
    );
    const tickMs = this.deps.tickMs ?? AGENT_USAGE_TICK_MS;
    // An end past the next tick is that tick's to see.
    if (!Number.isFinite(next) || next - now >= tickMs) return;
    this.resetTimer = setTimeout(() => void this.tick(), next - now + 1);
    this.resetTimer.unref?.();
  }

  private publish(readings: AgentUsageReading[]): void {
    const key = JSON.stringify(readings);
    if (key === this.latestKey) return;
    this.latestKey = key;
    this.latestReadings = readings;
    for (const listener of [...this.listeners]) {
      try {
        listener(readings);
      } catch (error) {
        logger.warn("An agent usage listener threw", { error });
      }
    }
  }
}

let shared: AgentUsageWatch | null = null;

/** This machine's one watch, built on first use. */
export function getAgentUsageWatch(): AgentUsageWatch {
  shared ??= new AgentUsageWatch(defaultDeps());
  return shared;
}

/** The watch if anything has built it: a summary sample never builds one. */
export function peekAgentUsageWatch(): AgentUsageWatch | null {
  return shared;
}

export function disposeAgentUsageWatch(): void {
  shared?.dispose();
  shared = null;
}

function defaultDeps(): AgentUsageWatchDeps {
  return {
    async listLiveAgents(fresh) {
      const [{ getPtyClient }, { getSharedTerminalSnapshot }] = await Promise.all([
        import("../../window/serviceRefs.js"),
        import("../sharedTerminalSnapshot.js"),
      ]);
      const pty = getPtyClient();
      if (!pty) return null;
      const { terminals, degraded } = fresh
        ? await pty.getAllTerminalsWithCompletenessAsync()
        : await getSharedTerminalSnapshot(pty);
      return liveAgentFolders(terminals, !degraded);
    },
    async canonicalCodexHome(home) {
      const { canonicalCodexHomeKey } = await import("../codex/CodexQuotaProfiles.js");
      return canonicalCodexHomeKey(home);
    },
    async claudeAccountKey(configDir) {
      const { claudeLiveAccountKey } = await import("../claude/ClaudeUsageService.js");
      return claudeLiveAccountKey(configDir);
    },
    async readCodexHomes(homes, stillWanted) {
      const { readCodexQuotaForHomes } = await import("../codex/CodexQuotaService.js");
      return readCodexQuotaForHomes(homes, stillWanted);
    },
    async readClaudeAccounts() {
      const { readClaudeUsageAccountsWithoutPanes } =
        await import("../claude/ClaudeUsageService.js");
      return readClaudeUsageAccountsWithoutPanes();
    },
    async readAntigravity(stillWanted) {
      const { readAntigravityQuota } = await import("../antigravity/AntigravityQuotaService.js");
      return readAntigravityQuota(stillWanted);
    },
    async readDefaultLoginNames() {
      const [{ store }, { sanitizeLoginName }] = await Promise.all([
        import("../../store.js"),
        import("../../../shared/utils/agentAccounts.js"),
      ]);
      const settings = store.get("agentSettings") as
        | { agents?: Record<string, { defaultLoginName?: unknown } | undefined> }
        | undefined;
      const agents = settings && typeof settings === "object" ? settings.agents : undefined;
      return {
        codex: sanitizeLoginName(agents?.codex?.defaultLoginName),
        claude: sanitizeLoginName(agents?.claude?.defaultLoginName),
      };
    },
    now: Date.now,
    monotonic: () => performance.now(),
  };
}
