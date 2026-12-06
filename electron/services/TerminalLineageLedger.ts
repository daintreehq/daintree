// eager-import-allow: reads/writes the lineage ledger via sync fs
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resilientAtomicWriteFileSync } from "../utils/fs.js";
import { windowsSystemTool } from "../utils/windowsExecutable.js";
import { killWindowsProcessTrees } from "../utils/windowsTreeKill.js";
import type { ClosedProcessOrigin } from "../../shared/types/processes.js";
import { classifyProcessStat, type ProcessExitState } from "./processExitState.js";

const execFileAsync = promisify(execFile);

const LEDGER_VERSION = 1;
const LEDGER_FILE_PREFIX = "pty-lineage";
const REAPING_SUFFIX = ".reaping";
const PROBE_TIMEOUT_MS = 3000;
/**
 * Total wall-clock budget for one synchronous verification pass. Teardown runs
 * on the pty-host's only thread — and the `immediate` path runs inside
 * `process.on("exit")`, which Main force-kills after a few seconds — so an
 * unresponsive `ps` must not be able to stall it for chunks x PROBE_TIMEOUT_MS. PIDs left
 * unverified when the budget runs out are simply not signalled.
 */
const SYNC_PROBE_BUDGET_MS = 2000;
/** Largest `-p` list handed to a single `ps`. Keeps us far under ARG_MAX. */
const PROBE_CHUNK_SIZE = 500;
/**
 * Ceiling on tracked PIDs across all roots in one host. A runaway build can
 * fork thousands of short-lived processes; the ledger keeps every one it has
 * seen until the OS reports it gone, so the set needs a hard bound. At the cap
 * we stop admitting new PIDs rather than evicting known ones — an evicted PID
 * is a leak we can no longer reach, which is the bug this file exists to fix.
 */
const MAX_TRACKED_PIDS = 4096;
/**
 * Boot-time tolerance for the persisted anchor, in seconds. `os.uptime()` is
 * derived from `kern.boottime` / `/proc/uptime`, so the computed boot epoch is
 * stable to within a second or two across reads. A reboot always shifts it by
 * far more than this, so the check reliably discards ledgers whose PIDs belong
 * to a previous boot's numbering.
 */
const BOOT_EPOCH_TOLERANCE_SEC = 120;
/** Grace period between the reaper's SIGTERM and its SIGKILL escalation. */
const REAP_ESCALATION_DELAY_MS = 500;
/**
 * How many launches may fail to resolve a persisted ledger before it is
 * discarded. A blocked or missing `ps` makes "already gone" and "cannot tell"
 * look identical, and deleting on the first ambiguous read would throw away the
 * only record of a survivor. Retrying forever would leak a file just as surely,
 * so the ambiguity gets a bounded number of chances.
 */
const MAX_REAP_ATTEMPTS = 3;
/**
 * Censuses a newly registered root may be absent from before we conclude it
 * never started. A sweep already in flight when the shell spawned will not
 * contain it, so closing on the first miss would disable tracking for a
 * perfectly healthy terminal.
 */
const MAX_UNSEEN_SWEEPS_BEFORE_CLOSE = 5;
/**
 * How long after a root closes before its remaining descendants are reported
 * as outliving it. Covers the 500ms SIGKILL escalation, the post-kill survivor
 * check and the census sweep that prunes what the kill reached — ordinary
 * teardown still settling is not something to tell the user about.
 */
export const CLOSED_SURVIVOR_GRACE_MS = 10_000;

/**
 * Pinned so the recorded identity string is reproducible. `lstart` renders
 * through `localtime()` with locale-dependent month and day names, and the
 * persisted ledger compares those strings across app launches — an unpinned
 * locale or a timezone change would silently invalidate every entry.
 */
export const PROBE_ENV = {
  ...process.env,
  LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8",
  TZ: "UTC",
};

/**
 * The subset of {@link ProcessTreeCache} the ledger reads. Declared structurally
 * so this module never imports the cache (and the cache never imports the
 * ledger) — the two are wired together in pty-host.ts.
 */
export interface LineageCensus {
  getProcess(pid: number): { pid: number; ppid: number; startTime?: string } | undefined;
  getDescendantPids(rootPid: number): number[];
}

interface TrackedPid {
  /**
   * OS-reported process start time, the pid-reuse guard. `null` until the
   * identity probe lands. An unidentified PID is never signalled — we cannot
   * prove it is still the process we observed.
   */
  startTime: string | null;
  /**
   * When the census that established this PID's ancestry was folded in. A
   * process whose start time is *newer* than this cannot be the descendant we
   * saw, so it is dropped rather than anchored.
   */
  observedAtMs: number;
  /** True when the last census showed this PID outside the root's live tree. */
  orphaned: boolean;
  /**
   * What the last identity probe that matched this start time saw of its exit.
   * Absent until a probe that reads state has confirmed it.
   */
  exitState?: ProcessExitState;
}

/**
 * What a root was when it registered, so a descendant that outlives it can be
 * traced back to the terminal or plugin that started it.
 */
export type LineageOrigin = ClosedProcessOrigin;

/** A tracked descendant still running after its root closed. */
export interface ClosedLineageSurvivor {
  pid: number;
  startTime: string;
  rootPid: number;
  origin: LineageOrigin | null;
  closedAtMs: number;
  /** The last identity probe saw it exiting: it took a fatal signal and the kernel hasn't released it. */
  exiting: boolean;
}

interface RootEntry {
  /**
   * `active` roots discover new descendants each sweep. `closing` roots have
   * had their terminal torn down: we stop discovering from the root, so a
   * recycled root PID can never adopt a dead terminal's lineage.
   */
  state: "active" | "closing";
  pids: Map<number, TrackedPid>;
  /**
   * The root's parent PID as first seen by the census. A root is only keyed by
   * PID, and a PID outlives the process holding it — if this changes, the
   * number has been handed to something that is not our shell, and the root
   * must stop discovering before it adopts a stranger's process tree.
   */
  rootPpid: number | null;
  /** Consecutive censuses that did not contain the root, before it was ever seen. */
  unseenSweeps: number;
  origin: LineageOrigin | null;
  /** When the root left `active`, or null while it is still active. */
  closedAtMs: number | null;
  /** When the root was registered. Its shell was created moments before. */
  registeredAtMs: number;
  /**
   * Windows: the root's `CreationDate` from the first census that listed it,
   * kept only if that process could be our shell — see
   * {@link couldBeRegisteredRoot}. Null until then, and on other platforms,
   * whose census carries no start time.
   */
  rootStartTime: string | null;
}

/** Root identity listener: see {@link TerminalLineageLedger.setRootIdentityListener}. */
export type RootIdentityListener = (
  rootPid: number,
  startTime: string,
  origin: LineageOrigin | null
) => void;

export interface PersistedLineageEntry {
  pid: number;
  startTime: string;
  rootPid: number;
}

interface PersistedLineageFile {
  version: number;
  bootEpochSec: number;
  owner: string;
  updatedAt: number;
  entries: PersistedLineageEntry[];
  /** Launches that read this file but could not resolve its PIDs. */
  attempts?: number;
}

/** A probe result that distinguishes "gone" from "could not tell". */
interface ProbeResult {
  startTimes: Map<number, string>;
  /**
   * PIDs the probe could not resolve because the probe itself failed, as
   * opposed to PIDs it resolved as absent. Only the latter is evidence that a
   * process is gone; treating the former the same way is how a blocked `ps`
   * silently discards a live survivor.
   */
  unresolved: Set<number>;
  /**
   * Exit state per PID, read in the same row as its start time so it always
   * belongs to that identity. Empty where the probe carries none (Windows).
   */
  states: Map<number, ProcessExitState>;
}

/**
 * Seconds since the epoch at which this machine booted. Used as the persisted
 * ledger's validity anchor: PID numbering restarts at boot, so entries written
 * before a reboot address processes that no longer exist under those numbers.
 */
export function currentBootEpochSec(): number {
  return Math.round(Date.now() / 1000 - os.uptime());
}

function sanitizeShardSuffix(service: string | undefined): string {
  if (!service || service === "daintree-pty-host") return "";
  return service.replace(/^daintree-pty-host:?/, "").replace(/[^a-zA-Z0-9_-]/g, "");
}

/**
 * Ledger file for one pty-host shard. Each shard is its own process with its
 * own terminals, and the write is a whole-file replace, so shards must not
 * share a path — mirrors the per-shard split in `pty-host/emergencyLog.ts`.
 */
export function lineageFilePath(userDataPath: string, shardService?: string): string {
  const suffix = sanitizeShardSuffix(shardService);
  const name = suffix ? `${LEDGER_FILE_PREFIX}-${suffix}.json` : `${LEDGER_FILE_PREFIX}.json`;
  return path.join(userDataPath, name);
}

function parsePsStartTimes(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = parseInt(match[1], 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    // Regex captures are V8 sliced strings pinning the whole ps stdout for as
    // long as the ledger retains them, and ledger entries outlive many sweeps.
    // Buffer.from() is the only idiom that forces a flat copy (lesson #10410).
    out.set(pid, Buffer.from(match[2]).toString());
  }
  return out;
}

/**
 * `ps -o pid=,lstart=,stat=` rows. STAT is the last column so the start time
 * keeps the same permissive capture {@link parsePsStartTimes} uses; a row
 * whose last token isn't a STAT (a Windows ISO stamp, an `lstart` year) has no
 * state rather than a truncated start time.
 */
function parsePsIdentityRows(stdout: string): Map<number, { startTime: string; stat?: string }> {
  const out = new Map<number, { startTime: string; stat?: string }>();
  for (const line of stdout.split("\n")) {
    // STAT starts with a state letter (Linux `t` included) or macOS's `?`; an
    // `lstart` year or an ISO stamp never matches it.
    const match = line.match(/^\s*(\d+)\s+(.+?)(?:\s+([A-Za-z?][A-Za-z<>+?]*))?\s*$/);
    if (!match) continue;
    const pid = parseInt(match[1], 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    // Flat copy, as in parsePsStartTimes (lesson #10410).
    out.set(pid, {
      startTime: Buffer.from(match[2]).toString(),
      ...(match[3] ? { stat: match[3] } : {}),
    });
  }
  return out;
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

function chunk(pids: number[], size: number): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < pids.length; i += size) {
    chunks.push(pids.slice(i, i + size));
  }
  return chunks;
}

function windowsStartTimeScript(pids: number[]): string {
  const filter = pids.map((p) => `ProcessId=${p}`).join(" or ");
  return (
    "$ErrorActionPreference = 'SilentlyContinue'; " +
    `Get-CimInstance Win32_Process -Filter '${filter}' | ` +
    "ForEach-Object { if ($_.CreationDate) { \"$($_.ProcessId) $($_.CreationDate.ToString('o'))\" } }"
  );
}

/**
 * Batched process start-time lookup, reporting whether the probe itself failed.
 *
 * "No entry for this PID" and "the probe could not run" are different facts:
 * the first means the process is gone, the second means we know nothing. Only
 * the first may be treated as permission to forget a tracked descendant.
 *
 * One subprocess per chunk rather than one per PID — a busy agent terminal can
 * produce dozens of new descendants per sweep, and a spawn each would cost more
 * than the census itself.
 */
async function probeStartTimesDetailed(pids: number[]): Promise<ProbeResult> {
  const startTimes = new Map<number, string>();
  const unresolved = new Set<number>();
  const states = new Map<number, ProcessExitState>();
  if (pids.length === 0) return { startTimes, unresolved, states };
  const take = (stdout: string): void => {
    for (const [pid, row] of parsePsIdentityRows(stripBom(stdout))) {
      startTimes.set(pid, row.startTime);
      if (row.stat) states.set(pid, classifyProcessStat(row.stat));
    }
  };

  for (const group of chunk(pids, PROBE_CHUNK_SIZE)) {
    try {
      const { stdout } =
        process.platform === "win32"
          ? await execFileAsync(
              windowsSystemTool("powershell.exe"),
              [
                "-NoProfile",
                "-NonInteractive",
                "-NoLogo",
                "-Command",
                windowsStartTimeScript(group),
              ],
              {
                windowsHide: true,
                encoding: "utf8",
                shell: false,
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
              }
            )
          : await execFileAsync("ps", ["-o", "pid=,lstart=,stat=", "-p", group.join(",")], {
              encoding: "utf8",
              shell: false,
              env: PROBE_ENV,
              signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });
      take(stdout);
    } catch (err) {
      const stdout = (err as { stdout?: string })?.stdout;
      if (typeof stdout === "string" && stdout.length > 0) take(stdout);
      // A numeric `code` is the child's exit status, so the probe *ran* — `ps`
      // exits 1 when none of the requested PIDs exist, which is a real answer
      // ("all gone"), not a failure. A string code (ENOENT, ABORT_ERR) means
      // the probe never produced an answer, and the PIDs it covered stay
      // unresolved rather than being presumed dead.
      const code = (err as NodeJS.ErrnoException).code;
      if (typeof code !== "number") {
        for (const pid of group) {
          if (!startTimes.has(pid)) unresolved.add(pid);
        }
      }
    }
  }

  return { startTimes, unresolved, states };
}

/** {@link probeStartTimesDetailed} without the failure flag. */
export async function probeStartTimes(pids: number[]): Promise<Map<number, string>> {
  return (await probeStartTimesDetailed(pids)).startTimes;
}

/**
 * Wall-clock deadline shared by every sync probe in one host teardown, or
 * `null` outside one.
 */
let teardownProbeDeadlineMs: number | null = null;

/**
 * Arm the shared budget for a host teardown.
 *
 * {@link SYNC_PROBE_BUDGET_MS} is per invocation, but teardown disposes every
 * terminal in turn on the host's only thread and each disposal can run two
 * verification passes — up to 2N `ps` spawns, each otherwise entitled to the
 * full budget, inside the deadline Main allows before it force-kills the host. One
 * deadline for the whole sequence is what the budget was always meant to be.
 */
export function beginTeardownProbeWindow(budgetMs: number = SYNC_PROBE_BUDGET_MS): void {
  teardownProbeDeadlineMs = Date.now() + budgetMs;
}

/** Release the shared budget, restoring per-invocation behaviour. */
export function endTeardownProbeWindow(): void {
  teardownProbeDeadlineMs = null;
}

/**
 * Synchronous counterpart of {@link probeStartTimes}. Required at kill time:
 * `ProcessTreeKiller.execute()` runs synchronously, and its `immediate` path
 * runs inside `process.on("exit")` where no async work can complete.
 *
 * Bounded by {@link SYNC_PROBE_BUDGET_MS} in total, not per chunk, and by the
 * teardown window from {@link beginTeardownProbeWindow} when one is armed. PIDs
 * in a chunk that is never reached stay unverified, and unverified means
 * unsignalled.
 */
export function probeStartTimesSync(
  pids: number[],
  budgetMs: number = SYNC_PROBE_BUDGET_MS
): Map<number, string> {
  const result = new Map<number, string>();
  if (pids.length === 0) return result;

  const deadline = Math.min(Date.now() + budgetMs, teardownProbeDeadlineMs ?? Infinity);

  for (const group of chunk(pids, PROBE_CHUNK_SIZE)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const timeout = Math.min(PROBE_TIMEOUT_MS, remaining);
      const spawned =
        process.platform === "win32"
          ? spawnSync(
              windowsSystemTool("powershell.exe"),
              [
                "-NoProfile",
                "-NonInteractive",
                "-NoLogo",
                "-Command",
                windowsStartTimeScript(group),
              ],
              { windowsHide: true, encoding: "utf8", timeout }
            )
          : spawnSync("ps", ["-o", "pid=,lstart=", "-p", group.join(",")], {
              encoding: "utf8",
              env: PROBE_ENV,
              timeout,
            });
      const stdout = typeof spawned?.stdout === "string" ? spawned.stdout : "";
      if (!stdout) continue;
      for (const [pid, startTime] of parsePsStartTimes(stripBom(stdout))) {
        result.set(pid, startTime);
      }
    } catch {
      // Fail closed — unidentified PIDs are not signalled.
    }
  }

  return result;
}

/**
 * Upper bound on one kill-time census. Shorter than {@link PROBE_TIMEOUT_MS}
 * because a kill pays it twice (SIGTERM pass and escalation) on the host's only
 * thread, and a census that cannot finish in this long is no fresher than the
 * cached one the caller falls back to.
 */
const KILL_CENSUS_TIMEOUT_MS = 500;
const KILL_CENSUS_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * One atomic process-table read taken at kill time: ancestry and identity
 * from the same `ps` invocation, so a parent/child link and the start time that
 * proves who the child is can never come from different moments.
 */
export interface KillCensus {
  /** `lstart` in the same form {@link probeStartTimesSync} records, or undefined if absent. */
  startTimeOf(pid: number): string | undefined;
  childrenOf(pid: number): readonly number[];
}

/**
 * Fresh, lean census for the kill path (#13165). The periodic
 * {@link ProcessTreeCache} snapshot is seconds stale — and stale indefinitely
 * while its `ps` keeps timing out — so anything spawned since its last sweep
 * would otherwise get no signal at all. Only pid, ppid and lstart are read: no
 * command strings or CPU columns, which are what made the periodic census
 * expensive (#12513), and it runs only when a terminal is actually killed.
 *
 * Returns null on any doubt — failure, timeout, overflow, or output missing
 * our own row (a truncated table) — so callers fall back rather than treat an
 * incomplete table as proof that a process is gone.
 */
export function takeKillCensusSync(budgetMs: number = KILL_CENSUS_TIMEOUT_MS): KillCensus | null {
  if (process.platform === "win32") return null;
  const deadline = Math.min(Date.now() + budgetMs, teardownProbeDeadlineMs ?? Infinity);
  const timeout = deadline - Date.now();
  if (timeout <= 0) return null;

  let stdout: string;
  try {
    const spawned = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart="], {
      encoding: "utf8",
      env: PROBE_ENV,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: KILL_CENSUS_MAX_BUFFER,
    });
    if (!spawned || spawned.error || spawned.status !== 0) return null;
    stdout = typeof spawned.stdout === "string" ? spawned.stdout : "";
  } catch {
    return null;
  }
  return parseKillCensus(stdout);
}

export function parseKillCensus(stdout: string): KillCensus | null {
  const startTimes = new Map<number, string>();
  const children = new Map<number, number[]>();
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/);
    if (!match) continue;
    const pid = parseInt(match[1], 10);
    const ppid = parseInt(match[2], 10);
    if (!Number.isInteger(pid) || pid <= 0 || startTimes.has(pid)) continue;
    startTimes.set(pid, match[3]);
    if (pid === ppid) continue;
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  if (!startTimes.has(process.pid)) return null;
  return {
    startTimeOf: (pid) => startTimes.get(pid),
    childrenOf: (pid) => children.get(pid) ?? [],
  };
}

/**
 * True when a process with this start time could be the descendant observed at
 * `observedAtMs`. A process born *after* we saw the ancestry is a different
 * process that inherited the PID, so anchoring to it would make the ledger
 * "verify" a stranger for the rest of the terminal's life.
 *
 * Unparseable start times (an unexpected `ps` format, despite {@link PROBE_ENV})
 * skip the check rather than disabling tracking outright — kill-time
 * re-verification still applies.
 */
function couldPredateObservation(startTime: string, observedAtMs: number): boolean {
  // PROBE_ENV pins TZ=UTC, so the zoneless `lstart` string denotes UTC. The
  // Windows form is already a zoned ISO timestamp, which the suffix would
  // break — fall back to parsing it as-is. (The guard is only load-bearing on
  // POSIX anyway: the Windows census carries ppid and CreationDate in the same
  // row, so there is no window between observing ancestry and learning
  // identity.)
  let parsed = Date.parse(`${startTime} UTC`);
  if (Number.isNaN(parsed)) parsed = Date.parse(startTime);
  if (Number.isNaN(parsed)) return true;
  // `lstart` has one-second granularity; allow a second of slack.
  return parsed <= observedAtMs + 1000;
}

/**
 * Seconds of slack either side of a root's registration within which a census
 * row may be taken as that root's own identity. The shell is created just
 * before it is registered — moments before, or a few event-loop turns when
 * ConPTY reports its PID late — so a process created after registration plus
 * the clock's slack holds a PID our shell already gave up, and one created
 * long before is the PID's previous holder, caught by a census that began
 * before the shell existed.
 */
const ROOT_IDENTITY_AFTER_MS = 1000;
const ROOT_IDENTITY_BEFORE_MS = 10_000;

/** Whether a process created at `startTime` could be the root registered at `registeredAtMs`. */
function couldBeRegisteredRoot(startTime: string, registeredAtMs: number): boolean {
  const createdAtMs = Date.parse(startTime);
  if (!Number.isFinite(createdAtMs)) return false;
  return (
    createdAtMs <= registeredAtMs + ROOT_IDENTITY_AFTER_MS &&
    createdAtMs >= registeredAtMs - ROOT_IDENTITY_BEFORE_MS
  );
}

/**
 * Records every descendant ever observed under a PTY shell, so teardown can
 * still reach the ones that have since reparented to PID 1.
 *
 * Every existing cleanup tier walks *down* from a live root at the moment of
 * teardown, which structurally cannot see a process that detached earlier
 * (#12203: 64 `zsh` loops left pinning 13 cores for three days). The ledger
 * inverts that: while a descendant is still reachable by the periodic census
 * it is written down, and it stays written down after its parent dies and the
 * OS reparents it away.
 *
 * Three invariants keep the wider kill set safe:
 *
 * - **Every entry is anchored to a start time taken no later than the census
 *   that established its ancestry.** A PID with no recorded start time, or
 *   whose start time differs at kill time, is never signalled — it is a
 *   different process now, not the one we observed (lesson #10950).
 * - **`closing` roots stop discovering.** Once a terminal is torn down its root
 *   PID can be recycled, so a recycled root must not be able to adopt the dead
 *   terminal's lineage. A root whose PID vanishes closes automatically.
 * - **Ambiguity never authorises a kill.** A probe that could not run is not
 *   evidence that a process is gone, and is never treated as such.
 *
 * This is a mitigation, not a containment primitive: a descendant that forks,
 * detaches, and is never sampled by the census is invisible to it. macOS offers
 * no public process-lifecycle event stream that would close that window
 * (`EVFILT_PROC` + `NOTE_TRACK` is `ENOTSUP`; EndpointSecurity is entitled), so
 * the sampling interval bounds — but does not eliminate — the miss.
 */
export class TerminalLineageLedger {
  private roots = new Map<number, RootEntry>();
  private trackedCount = 0;
  private loggedCapWarning = false;
  private pendingIdentification = new Set<number>();
  private identifyInFlight = false;
  private exitRecheckInFlight = false;
  private lastPersistedJson: string | null = null;
  private disposed = false;
  /**
   * The most recent census. Used only to enumerate a confirmed orphan's current
   * children at adoption time — never as evidence of identity, which is always
   * a live probe.
   */
  private lastCensus: LineageCensus | null = null;
  /** When {@link lastCensus} was folded in, the observation time for adoptions. */
  private lastCensusAtMs = 0;
  private rootIdentityListener: RootIdentityListener | null = null;

  constructor(
    private readonly filePath: string | null,
    private readonly owner: string = "daintree-pty-host"
  ) {}

  /** Begin tracking a PTY shell's lineage. Called when its killer is built. */
  registerRoot(rootPid: number, origin?: LineageOrigin | null): void {
    if (this.disposed || !Number.isInteger(rootPid) || rootPid <= 1) return;
    if (this.roots.has(rootPid)) {
      // A recycled root PID must start from an empty lineage, never inherit the
      // previous terminal's descendants.
      this.dropRoot(rootPid);
    }
    this.roots.set(rootPid, {
      state: "active",
      pids: new Map(),
      rootPpid: null,
      unseenSweeps: 0,
      origin: origin ?? null,
      closedAtMs: null,
      registeredAtMs: Date.now(),
      rootStartTime: null,
    });
  }

  /**
   * Windows: the root's own creation time, as the first census that listed it
   * saw it — the identity a kill of the root passes so the helper refuses
   * whatever holds the PID if it is no longer this shell. Undefined until a
   * census has listed it, and always off Windows.
   */
  getRootStartTime(rootPid: number): string | undefined {
    return this.roots.get(rootPid)?.rootStartTime ?? undefined;
  }

  /**
   * Be told when a root's identity is first established (Windows only). The
   * pty-host forwards a terminal's to Main, which has only the bare PID and
   * needs the identity to clean up safely after a host crash.
   */
  setRootIdentityListener(listener: RootIdentityListener | null): void {
    this.rootIdentityListener = listener;
  }

  private noteRootIdentity(rootPid: number, entry: RootEntry, startTime: string | undefined): void {
    if (process.platform !== "win32" || !startTime || entry.rootStartTime !== null) return;
    if (!couldBeRegisteredRoot(startTime, entry.registeredAtMs)) return;
    entry.rootStartTime = startTime;
    try {
      this.rootIdentityListener?.(rootPid, startTime, entry.origin);
    } catch (err) {
      console.warn("[TerminalLineageLedger] Root identity listener failed:", err);
    }
  }

  /**
   * Stop discovering new descendants for a root while keeping what we already
   * know. Called at teardown so the 500ms SIGKILL escalation and the persisted
   * ledger still see the survivors.
   */
  markRootClosing(rootPid: number): void {
    const entry = this.roots.get(rootPid);
    if (entry) this.close(entry);
  }

  /** Forget a root entirely. */
  unregisterRoot(rootPid: number): void {
    this.dropRoot(rootPid);
  }

  hasRoots(): boolean {
    return this.roots.size > 0;
  }

  isRoot(pid: number): boolean {
    return this.roots.has(pid);
  }

  /** Total tracked PIDs across every root. Exposed for tests and diagnostics. */
  getTrackedCount(): number {
    return this.trackedCount;
  }

  /**
   * Identified descendants of a root, with the root itself excluded. Entries
   * carry the start time recorded when they were first observed; callers that
   * intend to signal must go through {@link getVerifiedOrphanPids}.
   */
  getTrackedPids(rootPid: number): Array<{ pid: number; startTime: string }> {
    const entry = this.roots.get(rootPid);
    if (!entry) return [];
    const out: Array<{ pid: number; startTime: string }> = [];
    for (const [pid, tracked] of entry.pids) {
      if (pid === rootPid || !tracked.startTime) continue;
      out.push({ pid, startTime: tracked.startTime });
    }
    return out;
  }

  /**
   * Tracked descendants the caller's live walk can no longer reach, filtered to
   * the ones the OS still reports with the exact start time we recorded.
   *
   * This is the safety boundary for the widened kill set, and it is the *only*
   * set callers may signal. Ledger entries are by construction old — that is
   * what lets them outlive reparenting — so a PID being present proves nothing;
   * only a matching start time proves it is still the process we observed
   * (lesson #10950). Verification is a live OS query on every platform, never a
   * cached census read: the census can be seconds stale, which is exactly long
   * enough for a PID to have been recycled.
   */
  getVerifiedOrphanPids(
    rootPid: number,
    alreadyCovered: readonly number[],
    census?: KillCensus | null
  ): number[] {
    const covered = new Set(alreadyCovered);
    const candidates = this.getTrackedPids(rootPid).filter(
      (c) => !covered.has(c.pid) && !isForbiddenTarget(c.pid)
    );
    if (candidates.length === 0) return [];

    // A complete kill-time census is itself a live OS read, so it verifies
    // without spawning a second `ps`.
    if (census) {
      return candidates.filter((c) => census.startTimeOf(c.pid) === c.startTime).map((c) => c.pid);
    }
    const current = probeStartTimesSync(candidates.map((c) => c.pid));
    return candidates.filter((c) => current.get(c.pid) === c.startTime).map((c) => c.pid);
  }

  takeKillCensus(): KillCensus | null {
    return takeKillCensusSync();
  }

  /**
   * Record exit states a reap just read, so the next inventory shows them
   * without waiting for a sweep. Applies only where the recorded start time
   * still matches the one the reap verified.
   */
  noteExitStates(
    observed: readonly { pid: number; startTime: string; exitState: ProcessExitState }[]
  ): void {
    for (const { pid, startTime, exitState } of observed) {
      for (const entry of this.roots.values()) {
        const tracked = entry.pids.get(pid);
        // A zombie has finished; an older observation never brings it back.
        if (tracked && tracked.startTime === startTime && tracked.exitState !== "zombie") {
          tracked.exitState = exitState;
        }
      }
    }
  }

  /**
   * Identified descendants still tracked under a root that closed at least
   * `graceMs` ago. The census prunes the ones the OS no longer lists and the
   * identification pass re-verifies each one's start time and exit state every
   * sweep, so what remains is what was last seen as the process we recorded —
   * an observation from the last successful sweep, not a fresh probe. Anyone
   * signalling one of these must re-verify it first.
   */
  getClosedSurvivors(
    graceMs: number = CLOSED_SURVIVOR_GRACE_MS,
    nowMs: number = Date.now()
  ): ClosedLineageSurvivor[] {
    const out: ClosedLineageSurvivor[] = [];
    for (const [rootPid, entry] of this.roots) {
      if (entry.state !== "closing" || entry.closedAtMs === null) continue;
      if (nowMs - entry.closedAtMs < graceMs) continue;
      for (const [pid, tracked] of entry.pids) {
        if (pid === rootPid || !tracked.startTime || isForbiddenTarget(pid)) continue;
        // A PID can't be a survivor of one root while another root holds it.
        if (this.roots.has(pid)) continue;
        // Exited, waiting only for its parent to collect the status.
        if (tracked.exitState === "zombie") continue;
        out.push({
          pid,
          startTime: tracked.startTime,
          rootPid,
          origin: entry.origin,
          closedAtMs: entry.closedAtMs,
          exiting: tracked.exitState === "exiting",
        });
      }
    }
    return out;
  }

  /**
   * Fold one process census into the ledger: admit newly seen descendants,
   * drop the ones the OS says are gone, and refresh orphan flags.
   *
   * Runs synchronously inside the cache's refresh so the ledger is current
   * before any subscriber reads it. Start-time identification for new PIDs is
   * kicked off asynchronously and lands on a later sweep; until it does, those
   * PIDs are tracked but not signallable.
   */
  reconcile(census: LineageCensus): void {
    if (this.disposed) return;
    const censusAtMs = Date.now();
    this.lastCensus = census;
    this.lastCensusAtMs = censusAtMs;
    if (this.roots.size === 0) return;

    for (const [rootPid, entry] of this.roots) {
      // A root that is gone — or whose PID now belongs to something else — can
      // never legitimately gain descendants again, and leaving it `active`
      // would let it adopt an unrelated process tree. Covers the terminal whose
      // construction failed after its killer registered, which reaches no
      // teardown path that would close it.
      if (entry.state === "active") {
        const rootProc = census.getProcess(rootPid);
        if (rootProc) {
          entry.unseenSweeps = 0;
          if (entry.rootPpid === null) {
            entry.rootPpid = rootProc.ppid;
            this.noteRootIdentity(rootPid, entry, rootProc.startTime);
          } else if (entry.rootPpid !== rootProc.ppid) {
            this.close(entry);
          } else if (entry.rootStartTime === null) {
            // A first sighting without a usable CreationDate must not leave the
            // shell unidentified for good.
            this.noteRootIdentity(rootPid, entry, rootProc.startTime);
          }
        } else if (entry.rootPpid !== null) {
          // Seen before, gone now — the terminal ended without a teardown we
          // observed.
          this.close(entry);
        } else if (++entry.unseenSweeps >= MAX_UNSEEN_SWEEPS_BEFORE_CLOSE) {
          // Never seen at all. A census that *started* before this shell
          // spawned legitimately lacks it, so one miss proves nothing and
          // closing on it would silently disable tracking for a healthy
          // terminal. Give it a few sweeps, then assume the spawn failed.
          this.close(entry);
        }
      }

      // Prune first so the orphan flags below are current for *this* sweep.
      // Flagging after discovery would delay a freshly detached member's own
      // children by a full sweep.
      this.prune(entry, census);
      this.flagOrphans(entry, rootPid, census);

      if (entry.state === "active") {
        for (const pid of census.getDescendantPids(rootPid)) {
          this.admit(entry, pid, censusAtMs);
        }
      }

      // Note: descendants of detached members are NOT adopted here. That
      // happens in the identification pass, where the parent's identity has
      // just been re-confirmed — see adoptFromConfirmedOrphans().
    }

    for (const [rootPid, entry] of [...this.roots]) {
      if (entry.state === "closing" && entry.pids.size === 0) {
        this.roots.delete(rootPid);
      }
    }

    this.scheduleIdentification();
    this.persist();
  }

  dispose(): void {
    this.disposed = true;
    this.lastCensus = null;
    this.roots.clear();
    this.pendingIdentification.clear();
    this.trackedCount = 0;
  }

  private close(entry: RootEntry): void {
    if (entry.state === "closing") return;
    entry.state = "closing";
    entry.closedAtMs = Date.now();
  }

  /** Drop entries the OS says are gone, or that a recycled PID now holds. */
  private prune(entry: RootEntry, census: LineageCensus): void {
    for (const [pid, tracked] of [...entry.pids]) {
      const proc = census.getProcess(pid);
      if (!proc) {
        entry.pids.delete(pid);
        this.trackedCount--;
        continue;
      }
      // Windows carries a start time in the census, so recycling is caught
      // here too. POSIX recycling is caught by the pre-signal re-verification.
      if (tracked.startTime && proc.startTime && proc.startTime !== tracked.startTime) {
        entry.pids.delete(pid);
        this.trackedCount--;
      }
    }
  }

  /**
   * Refresh the "has this left our tree" flag, which decides what the killer
   * must reach through the ledger rather than its live walk, and which members
   * get re-verified before they may adopt children.
   *
   * Defined as *unreachable from the root in this census*, not "its parent is
   * missing". A detached wrapper's own children still have a live parent, so a
   * parent-based test would leave them out of the verified kill set and let
   * them survive the teardown that reaps their wrapper.
   */
  private flagOrphans(entry: RootEntry, rootPid: number, census: LineageCensus): void {
    const reachable = new Set(census.getDescendantPids(rootPid));
    for (const [pid, tracked] of entry.pids) {
      const proc = census.getProcess(pid);
      if (!proc) continue;
      if (
        tracked.startTime === null &&
        proc.startTime &&
        couldPredateObservation(proc.startTime, tracked.observedAtMs)
      ) {
        tracked.startTime = proc.startTime;
      }
      tracked.orphaned = !reachable.has(pid);
    }
  }

  private admit(entry: RootEntry, pid: number, observedAtMs: number): void {
    if (entry.pids.has(pid) || !Number.isInteger(pid) || pid <= 1) return;
    if (this.trackedCount >= MAX_TRACKED_PIDS) {
      if (!this.loggedCapWarning) {
        this.loggedCapWarning = true;
        console.warn(
          `[TerminalLineageLedger] Tracking cap of ${MAX_TRACKED_PIDS} PIDs reached — detached descendants beyond this point will not be reaped`
        );
      }
      return;
    }
    entry.pids.set(pid, { startTime: null, observedAtMs, orphaned: false });
    this.trackedCount++;
    this.pendingIdentification.add(pid);
  }

  private dropRoot(rootPid: number): void {
    const entry = this.roots.get(rootPid);
    if (!entry) return;
    this.trackedCount -= entry.pids.size;
    if (this.trackedCount < 0) this.trackedCount = 0;
    this.roots.delete(rootPid);
  }

  /**
   * Resolve identities for newly admitted PIDs, and re-verify the orphans we
   * already hold.
   *
   * Re-verification is what stops a recycled orphan from laundering an
   * unrelated process tree into the ledger. On POSIX the census carries no
   * start time, so `prune` cannot tell that a tracked orphan's PID now belongs
   * to someone else — and a tracked orphan is allowed to adopt descendants.
   * Without this, a stale identity would keep authorising adoptions forever.
   * The cost is one batched `ps` per sweep and only while orphans exist, which
   * is already the exceptional case.
   *
   * The same read records each identity's exit state; a closed root's
   * still-attached descendants get theirs from {@link scheduleExitStateRecheck}.
   */
  private scheduleIdentification(): void {
    this.scheduleExitStateRecheck();
    const orphanChecks: number[] = [];
    for (const entry of this.roots.values()) {
      for (const [pid, tracked] of entry.pids) {
        if (tracked.orphaned && tracked.startTime) orphanChecks.push(pid);
      }
    }
    if (this.identifyInFlight) return;
    const newPids = [...this.pendingIdentification];
    if (newPids.length === 0 && orphanChecks.length === 0) return;
    this.pendingIdentification.clear();

    const pids = [...new Set([...newPids, ...orphanChecks])];
    this.identifyInFlight = true;
    void probeStartTimesDetailed(pids)
      .then(({ startTimes, unresolved, states }) => {
        if (this.disposed) return;
        for (const entry of this.roots.values()) {
          for (const [pid, tracked] of [...entry.pids]) {
            const startTime = startTimes.get(pid);

            if (tracked.startTime !== null) {
              // Already anchored — this pass is a liveness/identity re-check.
              // Unresolved means we could not tell, which is never grounds to
              // forget it; absent means the census will prune it shortly.
              if (unresolved.has(pid) || startTime === undefined) continue;
              if (startTime === tracked.startTime) {
                const state = states.get(pid);
                if (state) tracked.exitState = state;
                continue;
              }
              entry.pids.delete(pid);
              this.trackedCount--;
              continue;
            }

            if (!startTime) continue;
            if (couldPredateObservation(startTime, tracked.observedAtMs)) {
              tracked.startTime = startTime;
              const state = states.get(pid);
              if (state) tracked.exitState = state;
              continue;
            }
            // Born after we saw the ancestry: the PID was recycled between the
            // census and this probe, so this is not our descendant.
            entry.pids.delete(pid);
            this.trackedCount--;
          }
        }
        this.adoptFromConfirmedOrphans(startTimes);
        // A PID the probe could not resolve stays permanently unsignallable
        // unless it goes back in the queue.
        for (const pid of unresolved) this.pendingIdentification.add(pid);
        // Identities changed, so the persisted set may have too — and a
        // crash before the next census would otherwise lose it.
        this.persist();
      })
      .catch(() => {
        for (const pid of newPids) this.pendingIdentification.add(pid);
      })
      .finally(() => {
        this.identifyInFlight = false;
      });
  }

  /**
   * Read the exit state of a closed root's identified descendants that are
   * still attached, which nothing else re-probes: it is what tells a process
   * stuck in its exit apart from one the close left running (#18383). Its own
   * probe, so it never delays or authorizes the identification pass's
   * adoptions. A start time that no longer matches drops the entry, exactly as
   * the orphan re-check does. Windows' probe carries no exit state, and its
   * census already checks creation times, so it is skipped there.
   */
  private scheduleExitStateRecheck(): void {
    if (this.exitRecheckInFlight || process.platform === "win32") return;
    const pids: number[] = [];
    for (const entry of this.roots.values()) {
      if (entry.state !== "closing") continue;
      for (const [pid, tracked] of entry.pids) {
        if (tracked.startTime && !tracked.orphaned) pids.push(pid);
      }
    }
    if (pids.length === 0) return;
    this.exitRecheckInFlight = true;
    void probeStartTimesDetailed(pids)
      .then(({ startTimes, unresolved, states }) => {
        if (this.disposed) return;
        let dropped = false;
        for (const entry of this.roots.values()) {
          for (const pid of pids) {
            const tracked = entry.pids.get(pid);
            if (!tracked?.startTime || unresolved.has(pid)) continue;
            const startTime = startTimes.get(pid);
            if (startTime === undefined) continue;
            if (startTime === tracked.startTime) {
              const state = states.get(pid);
              if (state) tracked.exitState = state;
              continue;
            }
            entry.pids.delete(pid);
            this.trackedCount--;
            dropped = true;
          }
        }
        if (dropped) this.persist();
      })
      .catch(() => {})
      .finally(() => {
        this.exitRecheckInFlight = false;
      });
  }

  /**
   * Admit the current children of every orphan this probe just confirmed.
   *
   * A wrapper that detaches and then forks a build owns that build, and nothing
   * else can reach it. But ownership rests entirely on the parent still being
   * our process, and on POSIX the census cannot establish that — it carries no
   * start time, so a recycled orphan still looks present and would launder a
   * stranger's whole process tree into the ledger.
   *
   * Adoption therefore runs here rather than in `reconcile`, keyed off a start
   * time confirmed by *this* probe. Doing it during the sweep instead would
   * always act on an identity that is at least one probe old.
   */
  private adoptFromConfirmedOrphans(startTimes: Map<number, string>): void {
    const census = this.lastCensus;
    if (!census) return;
    for (const entry of this.roots.values()) {
      for (const [pid, tracked] of [...entry.pids]) {
        if (!tracked.orphaned || !tracked.startTime) continue;
        if (startTimes.get(pid) !== tracked.startTime) continue;
        // The census, not now: this runs a full probe round-trip after the
        // sweep that enumerated these children, and `observedAtMs` is the
        // pid-reuse acceptance window. Stamping it here would widen that
        // window by the probe's latency for adopted grandchildren alone.
        for (const child of census.getDescendantPids(pid)) {
          this.admit(entry, child, this.lastCensusAtMs);
        }
      }
    }
  }

  /**
   * Write every identified descendant so a crashed host or a hard-killed app
   * can still reap them on the next launch.
   *
   * Attached descendants are persisted too, not just orphans. Killing a shell's
   * process group after a crash reaches only the shell: job control gives every
   * `cmd &` pipeline its own group, agent background work runs in its own
   * session, and a SIGKILLed shell never forwards SIGHUP to its jobs (#13166).
   * Those processes reparent to init the moment the shell dies, so whatever
   * this file holds is the only record left of them.
   */
  private persist(): void {
    if (!this.filePath) return;

    const entries: PersistedLineageEntry[] = [];
    for (const [rootPid, entry] of this.roots) {
      for (const [pid, tracked] of entry.pids) {
        if (!tracked.startTime) continue;
        entries.push({ pid, startTime: tracked.startTime, rootPid });
      }
    }
    entries.sort((a, b) => a.pid - b.pid);

    // Change-detection is the whole write gate. The set only moves when a
    // descendant is identified or dies, so a settled tree writes nothing — and
    // a time-based throttle on top would leave a fresh job unrecorded across
    // exactly the window a crash is most likely in.
    const signature = JSON.stringify(entries);
    if (signature === this.lastPersistedJson) return;

    try {
      if (entries.length === 0) {
        if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
      } else {
        const payload: PersistedLineageFile = {
          version: LEDGER_VERSION,
          bootEpochSec: currentBootEpochSec(),
          owner: this.owner,
          updatedAt: Date.now(),
          entries,
        };
        // Not durable: this runs on the pty-host thread that pumps every
        // terminal's output, at nearly every census while agents work, and the
        // two syncs only survive power loss or a kernel panic. That means a
        // reboot, and a previous boot's ledger is discarded on load without
        // acting on any entry, because its pids now name unrelated processes.
        // An app or host crash keeps whatever reached the page cache, and the
        // rename stays atomic.
        resilientAtomicWriteFileSync(this.filePath, JSON.stringify(payload), "utf-8", {
          durable: false,
        });
      }
      // Recorded only after the disk actually changed. Stamping it up front
      // would let a transient EBUSY or disk-full suppress every future retry
      // for an unchanged set, silently leaving no recovery record.
      this.lastPersistedJson = signature;
    } catch (err) {
      this.lastPersistedJson = null;
      console.warn("[TerminalLineageLedger] Failed to persist lineage ledger:", err);
    }
  }
}

function readLineageFile(filePath: string): PersistedLineageFile | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedLineageFile;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.version !== LEDGER_VERSION) return null;
    if (typeof parsed.bootEpochSec !== "number" || !Array.isArray(parsed.entries)) return null;
    const entries = parsed.entries.filter(
      (e): e is PersistedLineageEntry =>
        typeof e === "object" &&
        e !== null &&
        Number.isInteger(e.pid) &&
        e.pid > 1 &&
        typeof e.startTime === "string" &&
        e.startTime.length > 0
    );
    return { ...parsed, entries };
  } catch {
    return null;
  }
}

function deleteQuietly(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // best-effort
  }
}

/**
 * Rename a shard's live ledger out of the way so it can be reaped without
 * racing that shard's replacement. A restarted host writes a fresh file at the
 * original path, which would otherwise clobber the crashed host's survivors
 * before we ever read them.
 *
 * The claim name is unique per call: an earlier interrupted claim is another
 * host's unreaped survivor list, and overwriting it would destroy the only
 * record of those processes. The startup sweep picks up every claim it finds.
 */
let claimSequence = 0;

function claimLineageFile(source: string): string | null {
  const claimed = `${source}${REAPING_SUFFIX}-${Date.now()}-${process.pid}-${++claimSequence}`;
  try {
    if (!fs.existsSync(source)) return null;
    fs.renameSync(source, claimed);
    return claimed;
  } catch {
    return null;
  }
}

export function claimShardLineageFile(userDataPath: string, shardService?: string): string | null {
  return claimLineageFile(lineageFilePath(userDataPath, shardService));
}

/** Returns true when the process is gone or was successfully signalled. */
function killValidated(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ESRCH means it is already gone, which is the outcome we wanted.
    if (code === "ESRCH") return true;
    console.warn(`[TerminalLineageLedger] ${signal} pid=${pid}: ${(err as Error).message}`);
    return false;
  }
}

/**
 * PIDs we must never signal regardless of what a ledger file claims: init, our
 * own process, and our parent. A ledger is only ever written with descendants
 * of a PTY shell, so hitting one of these means the file is stale or corrupt.
 */
function isForbiddenTarget(pid: number): boolean {
  return pid <= 1 || pid === process.pid || pid === process.ppid;
}

/** What one reap pass observed. Counts are processes, never terminals. */
export interface LineageReapOutcome {
  /**
   * Entries that could not be resolved or did not end — the caller must keep
   * those, because forgetting them is the leak this whole file exists to
   * prevent.
   */
  survivors: PersistedLineageEntry[];
  /** Entries the OS still listed under the recorded start time. */
  found: number;
  /** Of {@link found}, the ones a re-check after signalling no longer listed. */
  ended: number;
  /** Of {@link found}, the ones still listed under the same identity afterwards. */
  stillRunning: number;
  /**
   * Of {@link found}, the ones a probe saw exiting: past any signal, waiting on
   * the kernel to finish. Not signalled again, and kept in {@link survivors}.
   */
  exiting: number;
  /** Entries no probe could answer for, before or after signalling. */
  unchecked: number;
  /** The exiting entries, for a caller that records what it saw. */
  exitingEntries: PersistedLineageEntry[];
}

const POST_KILL_CHECK_DELAY_MS = 100;
const TREE_KILL_TIMEOUT_MS = 3000;

export interface ReapLineageOptions {
  /** Log context for the reap line. */
  reason?: string;
  /**
   * Windows only: a tree kill also ends the target's current children, which
   * the reaper never verified one by one. Crash recovery wants that — the whole
   * recorded tree is going anyway — but a user-requested kill must reach only
   * the identities it was shown.
   */
  windowsTree?: boolean;
}

/**
 * Async so a slow kill never blocks the host thread its heartbeat runs on.
 *
 * One helper run for the whole batch, never `taskkill /T` (which follows
 * ParentProcessId links below a verified entry, and an older process naming a
 * reused PID as its parent is no child of ours) and never a bare PID. Each
 * entry travels with the start time it was recorded under; the helper checks
 * it against its own census and then against the handle it terminates
 * through, so an entry whose PID was reused since the probe is never touched.
 */
async function killEntriesWindows(
  entries: readonly PersistedLineageEntry[],
  tree: boolean
): Promise<void> {
  try {
    await killWindowsProcessTrees(
      entries.map((entry) => ({ pid: entry.pid, startTime: entry.startTime, tree })),
      { timeoutMs: TREE_KILL_TIMEOUT_MS }
    );
  } catch {
    // What the kill thought is not reported; the probe afterwards says what
    // the OS shows, and only that is.
  }
}

/**
 * Signal the entries whose identity still matches, re-verifying the batch
 * immediately before each signalling pass. A PID with no fresh start-time
 * match is never signalled, and a probe that could not run leaves its entries
 * unsignalled and unchecked rather than presumed gone. Every outcome counted
 * is what a probe observed afterwards, never what was sent.
 */
export async function reapLineageEntries(
  entries: readonly PersistedLineageEntry[],
  options: ReapLineageOptions = {}
): Promise<LineageReapOutcome> {
  const { reason = "left by an exited host", windowsTree = true } = options;
  const outcome: LineageReapOutcome = {
    survivors: [],
    found: 0,
    ended: 0,
    stillRunning: 0,
    exiting: 0,
    unchecked: 0,
    exitingEntries: [],
  };
  const candidates = entries.filter((e) => !isForbiddenTarget(e.pid));
  if (candidates.length === 0) return outcome;

  // A process already exiting is past what a signal can do, and a zombie has
  // exited; neither is signalled, and neither is "still running".
  const settle = (entry: PersistedLineageEntry, state: ProcessExitState | undefined): boolean => {
    if (state === "zombie") {
      outcome.ended++;
      return true;
    }
    if (state === "exiting") {
      outcome.exiting++;
      outcome.survivors.push(entry);
      outcome.exitingEntries.push(entry);
      return true;
    }
    return false;
  };

  const { startTimes, unresolved, states } = await probeStartTimesDetailed(
    candidates.map((e) => e.pid)
  );
  // "Absent" and "could not tell" are different facts — `ps` may be blocked by
  // the utility-process sandbox. Keep every entry we could not resolve, even
  // when other chunks answered.
  const retained = candidates.filter((e) => unresolved.has(e.pid));
  outcome.survivors.push(...retained);
  outcome.unchecked = retained.length;

  const matched = candidates.filter((e) => startTimes.get(e.pid) === e.startTime);
  outcome.found = matched.length;
  const confirmed = matched.filter((e) => !settle(e, states.get(e.pid)));
  if (confirmed.length === 0) return outcome;

  console.log(
    `[TerminalLineageLedger] Reaping ${confirmed.length} terminal descendant(s) ${reason}`
  );

  let signalled: PersistedLineageEntry[];
  if (process.platform === "win32") {
    await killEntriesWindows(confirmed, windowsTree);
    signalled = [...confirmed];
  } else {
    for (const entry of confirmed) {
      killValidated(entry.pid, "SIGTERM");
      // SIGTERM only queues while a process is stopped; SIGCONT lets the kernel
      // deliver it. Same ordering as ProcessTreeKiller (#9085).
      killValidated(entry.pid, "SIGCONT");
    }

    await new Promise((resolve) => setTimeout(resolve, REAP_ESCALATION_DELAY_MS));

    // Re-verify before escalating: a PID freed by the SIGTERM above may already
    // have been handed to an unrelated process.
    const after = await probeStartTimesDetailed(confirmed.map((e) => e.pid));
    signalled = [];
    for (const entry of confirmed) {
      // A failed escalation probe is not proof the SIGTERM worked — keep the
      // entry so the next launch can finish the job.
      if (after.unresolved.has(entry.pid)) {
        outcome.survivors.push(entry);
        outcome.unchecked++;
        continue;
      }
      if (after.startTimes.get(entry.pid) !== entry.startTime) {
        outcome.ended++;
        continue;
      }
      if (settle(entry, after.states.get(entry.pid))) continue;
      if (killValidated(entry.pid, "SIGKILL")) {
        signalled.push(entry);
      } else {
        outcome.survivors.push(entry);
        outcome.stillRunning++;
      }
    }
    if (signalled.length === 0) return outcome;
  }

  // A delivered SIGKILL or a completed tree kill is an attempt, not an
  // observation. Look once more so the outcome reports what the OS shows, and
  // keep anything still there or unanswerable for the next attempt.
  await new Promise((resolve) => setTimeout(resolve, POST_KILL_CHECK_DELAY_MS));
  const final = await probeStartTimesDetailed(signalled.map((e) => e.pid));
  for (const entry of signalled) {
    if (final.unresolved.has(entry.pid)) {
      outcome.survivors.push(entry);
      outcome.unchecked++;
    } else if (final.startTimes.get(entry.pid) === entry.startTime) {
      if (settle(entry, final.states.get(entry.pid))) continue;
      outcome.survivors.push(entry);
      outcome.stillRunning++;
    } else {
      outcome.ended++;
    }
  }
  return outcome;
}

/**
 * Running totals of what automatic reaping found since this process started.
 * Read by the processes view so a launch that cleaned up after a crash — or
 * could not check — says so, instead of the cleanup being invisible.
 */
export interface LineageReapReport {
  found: number;
  ended: number;
  stillRunning: number;
  exiting: number;
  unchecked: number;
  /** When the most recent reap that found or could not check anything finished. */
  lastAt: number;
}

let reapReport: LineageReapReport | null = null;

function recordReapOutcome(outcome: LineageReapOutcome): void {
  if (outcome.found === 0 && outcome.unchecked === 0) return;
  const prev = reapReport ?? {
    found: 0,
    ended: 0,
    stillRunning: 0,
    exiting: 0,
    unchecked: 0,
    lastAt: 0,
  };
  reapReport = {
    found: prev.found + outcome.found,
    ended: prev.ended + outcome.ended,
    stillRunning: prev.stillRunning + outcome.stillRunning,
    exiting: prev.exiting + outcome.exiting,
    unchecked: prev.unchecked + outcome.unchecked,
    lastAt: Date.now(),
  };
}

export function getLineageReapReport(): LineageReapReport | null {
  return reapReport ? { ...reapReport } : null;
}

/** Test seam: the report is process-global. */
export function resetLineageReapReportForTests(): void {
  reapReport = null;
}

async function reapLineageFile(filePath: string): Promise<void> {
  const parsed = readLineageFile(filePath);
  if (!parsed) {
    deleteQuietly(filePath);
    return;
  }

  // PID numbering restarts at boot, so entries from a previous boot address
  // whatever happens to hold those numbers now. Discard without signalling.
  if (Math.abs(parsed.bootEpochSec - currentBootEpochSec()) > BOOT_EPOCH_TOLERANCE_SEC) {
    deleteQuietly(filePath);
    return;
  }

  let survivors: PersistedLineageEntry[];
  try {
    const outcome = await reapLineageEntries(parsed.entries);
    recordReapOutcome(outcome);
    survivors = outcome.survivors;
  } catch (err) {
    console.warn("[TerminalLineageLedger] Reap failed:", err);
    survivors = parsed.entries;
    recordReapOutcome({
      survivors,
      found: 0,
      ended: 0,
      stillRunning: 0,
      exiting: 0,
      unchecked: survivors.length,
      exitingEntries: [],
    });
  }

  const attempts = (parsed.attempts ?? 0) + 1;
  if (survivors.length === 0 || attempts >= MAX_REAP_ATTEMPTS) {
    deleteQuietly(filePath);
    return;
  }

  try {
    const retainedFile: PersistedLineageFile = { ...parsed, entries: survivors, attempts };
    resilientAtomicWriteFileSync(filePath, JSON.stringify(retainedFile), "utf-8");
  } catch (err) {
    // Leave the original file in place. Deleting it here would discard the only
    // record of processes we just failed to reap.
    console.warn("[TerminalLineageLedger] Could not rewrite retained ledger:", err);
  }
}

/**
 * Kill descendants left behind by a previous session. Runs in Main before the
 * first pty-host fork; picks up both live ledger files (the app was killed
 * without a graceful teardown) and interrupted `.reaping` claims.
 */
export async function reapPersistedLineages(userDataPath: string): Promise<void> {
  let names: string[];
  try {
    names = fs.readdirSync(userDataPath);
  } catch {
    return;
  }

  const files = names.filter(
    (n) => n.startsWith(LEDGER_FILE_PREFIX) && (n.endsWith(".json") || n.includes(REAPING_SUFFIX))
  );
  if (files.length === 0) return;

  await Promise.all(
    files.map((name) => {
      const source = path.join(userDataPath, name);
      // A live `.json` is claimed first, exactly as ShardRecoveryCoordinator does. The
      // retry file the reaper writes for survivors it could not resolve would
      // otherwise land back on the path the next pty-host constructs its own
      // ledger at, and that host's first empty persist() unlinks it — the
      // bounded-attempt path would never survive a single terminal spawn.
      if (!name.includes(REAPING_SUFFIX)) {
        const claimed = claimLineageFile(source);
        return claimed ? reapLineageFile(claimed) : Promise.resolve();
      }
      return reapLineageFile(source);
    })
  );
}

/** Reap a ledger file already moved aside by {@link claimShardLineageFile}. */
export async function reapClaimedLineageFile(claimedPath: string): Promise<void> {
  await reapLineageFile(claimedPath);
}
