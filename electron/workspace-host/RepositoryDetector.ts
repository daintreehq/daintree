import { lstat } from "fs/promises";
import { join } from "path";
import { watchDirectory, type DirectoryWatchLease } from "../utils/directoryWatch.js";

// `git init` creates `.git` first and fills it over the next few milliseconds,
// so one short trailing debounce usually lands on a finished repository.
const PROBE_DEBOUNCE_MS = 150;

// For an init still writing when the first probe ran.
const PROBE_RETRY_DELAYS_MS = [250, 1_000, 3_000];

// `fs.watch` fails silently (watch limits, network volumes), so a stat of one
// path backs it up. Git itself runs only while a `.git` entry is there.
const MARKER_CHECK_INTERVAL_MS = 30_000;

// A `.git` that keeps failing the probe (bare, broken, refused by git) is probed
// again once it changes, or this often, since the cause can lie outside it.
const UNCHANGED_MARKER_REPROBE_MS = 5 * 60_000;

export interface RepositoryDetectorHost {
  isBackgrounded(): boolean;
  /** Read-only. Throws when git couldn't answer, which counts as "not yet". */
  isRepositoryRoot(): Promise<boolean>;
  onDetected(): void;
}

/**
 * Notices a folder with no repository gaining one, whoever creates it (#18591).
 *
 * Runs only in a host whose load found no repository, and holds one directory
 * watch and one slow stat: nothing here polls git status or creates a monitor
 * (#11405). It reports once and stops; the host is then replaced, since a load
 * can't be re-run in place.
 */
export class RepositoryDetector {
  private rootPath: string | null = null;
  private lease: DirectoryWatchLease | null = null;
  private interval: NodeJS.Timeout | null = null;
  private pendingCheck: NodeJS.Timeout | null = null;
  // Bumped by every arm and disarm, so a check in flight across one is dropped.
  private generation = 0;
  private checking = false;
  private recheck = false;
  private retries = 0;
  private rejected: { fingerprint: string; at: number } | null = null;

  constructor(private readonly host: RepositoryDetectorHost) {}

  /** Watch `rootPath` for its first repository. Checks at once: the load's own probe is already past. */
  start(rootPath: string): void {
    this.stop();
    this.rootPath = rootPath;
    this.resume();
  }

  /** Backgrounded: hold nothing. `resume` checks for what happened meanwhile. */
  pause(): void {
    this.generation++;
    this.checking = false;
    this.recheck = false;
    this.retries = 0;
    this.releaseWatch();
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    if (this.pendingCheck) clearTimeout(this.pendingCheck);
    this.pendingCheck = null;
  }

  resume(): void {
    if (this.rootPath === null || this.interval !== null || this.host.isBackgrounded()) return;
    this.generation++;
    this.rejected = null;
    this.interval = setInterval(() => {
      this.armWatch();
      void this.check();
    }, MARKER_CHECK_INTERVAL_MS);
    this.interval.unref?.();
    this.armWatch();
    void this.check();
  }

  stop(): void {
    this.pause();
    this.rootPath = null;
    this.rejected = null;
  }

  private armWatch(): void {
    if (this.lease || this.rootPath === null) return;
    try {
      const lease = watchDirectory(
        this.rootPath,
        (_eventType, name) => {
          if (this.lease !== lease) return;
          // A null name can't be classified; the check starts with a stat anyway.
          if (name !== null && name.toString() !== ".git") return;
          this.retries = 0;
          this.rejected = null;
          this.schedule(PROBE_DEBOUNCE_MS);
        },
        () => {
          if (this.lease === lease) this.releaseWatch();
        }
      );
      this.lease = lease;
    } catch {
      // Unwatchable for now. The interval still finds the repository, and
      // tries the watch again.
    }
  }

  private releaseWatch(): void {
    const lease = this.lease;
    this.lease = null;
    lease?.close();
  }

  private schedule(delayMs: number): void {
    if (this.pendingCheck) clearTimeout(this.pendingCheck);
    this.pendingCheck = setTimeout(() => {
      this.pendingCheck = null;
      void this.check();
    }, delayMs);
    this.pendingCheck.unref?.();
  }

  private async check(): Promise<void> {
    if (this.checking) {
      this.recheck = true;
      return;
    }
    const generation = this.generation;
    this.checking = true;
    const found = await this.probe(generation);
    if (generation !== this.generation) return;
    this.checking = false;
    if (found) {
      this.stop();
      this.host.onDetected();
      return;
    }
    if (this.recheck) {
      this.recheck = false;
      this.schedule(PROBE_DEBOUNCE_MS);
    }
  }

  private async probe(generation: number): Promise<boolean> {
    const fingerprint = await this.markerFingerprint();
    if (generation !== this.generation) return false;
    if (fingerprint === null) {
      this.retries = 0;
      this.rejected = null;
      return false;
    }
    if (
      this.rejected?.fingerprint === fingerprint &&
      Date.now() - this.rejected.at < UNCHANGED_MARKER_REPROBE_MS
    ) {
      return false;
    }
    if (await this.host.isRepositoryRoot().catch(() => false)) return true;
    if (generation !== this.generation) return false;
    const delay = PROBE_RETRY_DELAYS_MS[this.retries];
    if (delay === undefined) {
      this.rejected = { fingerprint, at: Date.now() };
      this.retries = 0;
    } else {
      this.retries++;
      this.schedule(delay);
    }
    return false;
  }

  /** `null` when there is no `.git` to ask git about, or it can't be read. */
  private async markerFingerprint(): Promise<string | null> {
    if (this.rootPath === null) return null;
    try {
      const stat = await lstat(join(this.rootPath, ".git"));
      return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
      return null;
    }
  }
}
