// eager-import-allow: reads/writes project state via sync fs
import type { ProjectState } from "../types/index.js";
import fs from "fs/promises";
import { existsSync } from "fs";
import { resilientAtomicWriteFile, resilientRename, resilientUnlink } from "../utils/fs.js";
import { TerminalSnapshotSchema, filterValidTerminalEntries } from "../schemas/ipc.js";
import { getProjectStateDir, isValidWorkspaceStateId, stateFilePath } from "./projectStorePaths.js";
import { PERF_MARKS } from "../../shared/perf/marks.js";
import { markPerformance, withPerformanceSpan } from "../utils/performance.js";
import { AppError } from "../utils/errorTypes.js";

const PROJECT_STATE_CACHE_TTL_MS = 60_000;
const PROJECT_STATE_CACHE_SWEEP_MS = 60_000;
// A read only retries while something keeps superseding it. Past this it fails
// rather than spin — and rather than hand back bytes it knows are out of date.
const PROJECT_STATE_READ_ATTEMPTS = 3;
// A held lock or an exhausted descriptor table says nothing about the bytes, so
// a read that hits one waits briefly and tries again before giving up.
const PROJECT_STATE_READ_RETRY_DELAYS_MS = [50, 150];
const TRANSIENT_READ_ERROR_CODES = new Set(["EBUSY", "EMFILE", "ENFILE", "EAGAIN"]);
// Windows reports AV, indexer and sync-client locks as these as well.
const WIN32_TRANSIENT_READ_ERROR_CODES = new Set(["EACCES", "EPERM"]);
// How long a failed quarantine rename waits before a read tries it again.
const PROJECT_STATE_QUARANTINE_RETRY_MS = 30_000;

export const PROJECT_STATE_SCHEMA_VERSION = 1;

interface ProjectStateCacheEntry {
  expiresAt: number;
  value: ProjectState | null;
}

/** What a disk read had to outlive to still be the newest answer it gives. */
interface ProjectStateReadFence {
  epoch: number;
  generation: number;
}

export interface ProjectStateReadResult {
  state: ProjectState | null;
  quarantinedPath?: string;
  /**
   * state.json exists but could neither be read nor moved aside, so `state` is
   * null without meaning "nothing saved". Every save is refused until a later
   * read can use the file or move it.
   */
  unreadableInPlace?: true;
}

/**
 * Notified after project state is successfully persisted, with exactly what
 * landed on disk — the post-validation state, or `null` when the state was
 * cleared away entirely.
 *
 * Exists so metadata derived from the terminals array (the resumable-agent
 * count behind the switcher's dot, #11801) is recomputed by the same write that
 * changes it, rather than by every would-be reader guessing when to look. It
 * fires only on success: a failed write leaves the previous derived value
 * standing, which is still the truth about what is on disk.
 */
export type ProjectStatePersistedObserver = (projectId: string, state: ProjectState | null) => void;

type ProjectStateUpdater = (
  existing: ProjectState | null
) => ProjectState | null | Promise<ProjectState | null>;

/** One caller's update, plus the settlement of the promise it was handed. */
interface QueuedUpdate {
  updater: ProjectStateUpdater;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * What one updater in a batch did, recorded rather than acted on.
 *
 * Settlement waits for the batch's save: a later updater that throws must not
 * resolve ahead of an earlier one whose result is still unwritten.
 */
type UpdateOutcome =
  | { entry: QueuedUpdate; kind: "wrote" }
  | { entry: QueuedUpdate; kind: "noop" }
  | { entry: QueuedUpdate; kind: "threw"; error: unknown };

export class ProjectStateManager {
  private projectStateCache = new Map<string, ProjectStateCacheEntry>();
  /** See {@link getSavedPanelIdsSeen}; null once released. */
  private savedPanelIdsSeen: Set<string> | null = new Set();
  /**
   * Bumped by every save, clear and invalidation of a project, so a disk read
   * that started before one of them can tell its bytes are no longer the
   * newest. Never reset or deleted: a counter that could return to an earlier
   * value would let a read from before the reset pass for current.
   */
  private stateGenerations = new Map<string, number>();
  /** The same, for invalidations that reach every project at once. */
  private cacheEpoch = 0;
  private pendingQuarantines = new Map<string, string>();
  // Projects whose state.json existed on disk this session but could not be read
  // into a complete terminal enumeration — future-schema quarantine, parse
  // failure, or any non-ENOENT read error. Distinct from `pendingQuarantines`
  // (a one-shot signal drained by hydration): this set is append-only and never
  // cleared for the lifetime of the process, so destructive maintenance that
  // relies on a *complete* set of known terminal ids (the boot .restore sweep)
  // can fail closed for a project whose ids it could never learn. An ENOENT
  // (genuinely no saved state) is authoritative emptiness, not unreadability,
  // and must never land here.
  private unreadableProjectIds = new Set<string>();
  /**
   * Projects whose state.json is still at its live path although the last read
   * could not use it: a read errno (never quarantined, since it is no evidence
   * the bytes are bad) or a quarantine rename that failed. Unlike
   * `unreadableProjectIds` this clears as soon as a read succeeds, finds no
   * file, or moves the file aside. While set, nothing is cached for the project
   * and every save is refused, so no write can replace bytes nobody preserved.
   */
  private unreadableInPlaceProjectIds = new Set<string>();
  /** When a read may next try to move an unreadable file aside, after a failed rename. */
  private quarantineRetryAt = new Map<string, number>();
  /**
   * Projects with a quarantine rename still retrying. Nothing but that rename's
   * own outcome may lift the save block meanwhile: a clear or a fresh save that
   * landed in the gap would put a file at the live path for the rename to move.
   */
  private quarantinesInFlight = new Set<string>();
  /**
   * Updates waiting BEHIND the batch a project's runner is currently applying.
   *
   * Not a promise tail any more: the whole point is that several updates
   * waiting together become one save, and a chain of `.then()` links can only
   * express one save each.
   */
  private writeQueues = new Map<string, QueuedUpdate[]>();
  /** Projects whose runner is live. Claimed before the runner starts. */
  private drainingProjects = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private onStatePersisted: ProjectStatePersistedObserver | null = null;

  constructor(private projectsConfigDir: string) {
    // Lazy eviction only fires on a re-read of the same projectId, so a
    // structuredClone-bearing entry for a project never touched again this
    // session is retained forever. Sweep expired entries proactively.
    this.sweepTimer = setInterval(() => this.sweepExpiredCache(), PROJECT_STATE_CACHE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * Install the post-write hook. Single-slot rather than a listener list: the
   * one consumer is the owning {@link ProjectStore}, and a set of subscribers
   * would invite derived state to be recomputed by several owners at once.
   */
  setStatePersistedObserver(observer: ProjectStatePersistedObserver | null): void {
    this.onStatePersisted = observer;
  }

  /**
   * Never lets a derived-metadata failure escape into the write path — the
   * state file is already committed by the time this runs, and throwing here
   * would report a successful save as a failure to its caller.
   */
  private notifyStatePersisted(projectId: string, state: ProjectState | null): void {
    if (!this.onStatePersisted) return;
    try {
      this.onStatePersisted(projectId, state);
    } catch (error) {
      console.error(
        `[ProjectStateManager] State-persisted observer failed for project ${projectId}:`,
        error
      );
    }
  }

  private sweepExpiredCache(): void {
    const now = Date.now();
    for (const [projectId, entry] of this.projectStateCache) {
      if (entry.expiresAt <= now) {
        this.projectStateCache.delete(projectId);
      }
    }
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.cacheEpoch++;
    this.projectStateCache.clear();
  }

  private bumpStateGeneration(projectId: string): void {
    this.stateGenerations.set(projectId, (this.stateGenerations.get(projectId) ?? 0) + 1);
  }

  private captureReadFence(projectId: string): ProjectStateReadFence {
    return { epoch: this.cacheEpoch, generation: this.stateGenerations.get(projectId) ?? 0 };
  }

  private isReadCurrent(projectId: string, fence: ProjectStateReadFence): boolean {
    return (
      fence.epoch === this.cacheEpoch &&
      fence.generation === (this.stateGenerations.get(projectId) ?? 0)
    );
  }

  private cloneProjectState(state: ProjectState | null): ProjectState | null {
    if (!state) return null;
    return structuredClone(state);
  }

  private getCachedProjectState(projectId: string): ProjectState | null | undefined {
    const cached = this.projectStateCache.get(projectId);
    if (!cached) return undefined;

    if (cached.expiresAt <= Date.now()) {
      this.projectStateCache.delete(projectId);
      return undefined;
    }

    return this.cloneProjectState(cached.value);
  }

  private setProjectStateCache(projectId: string, state: ProjectState | null): void {
    this.cacheUnsharedProjectState(projectId, this.cloneProjectState(state));
  }

  /**
   * Cache a value nothing else holds a reference to.
   *
   * {@link setProjectStateCache} clones because its argument is normally the
   * caller's object. A freshly parsed disk read is not: it is built here field
   * by field, and the only other reference handed out is the clone returned to
   * the caller. Cloning it a second time buys no isolation the first one did
   * not already provide, and a project's state is the largest thing this class
   * copies.
   */
  private cacheUnsharedProjectState(projectId: string, state: ProjectState | null): void {
    if (this.savedPanelIdsSeen && state) {
      for (const panel of state.terminals) this.savedPanelIdsSeen.add(panel.id);
    }
    this.projectStateCache.set(projectId, {
      expiresAt: Date.now() + PROJECT_STATE_CACHE_TTL_MS,
      value: state,
    });
  }

  /**
   * Every panel id a saved state has held since launch, in any workspace,
   * including panels saved out since: one restored and then trashed is no
   * longer saved, but undo brings it back under the same id. Null once
   * {@link releaseSavedPanelIdsSeen} has run, which is not the same as empty.
   */
  getSavedPanelIdsSeen(): ReadonlySet<string> | null {
    return this.savedPanelIdsSeen;
  }

  /** Stop collecting ids: only the startup sweep of panel storage needs them. */
  releaseSavedPanelIdsSeen(): void {
    this.savedPanelIdsSeen = null;
  }

  invalidateProjectStateCache(projectId?: string): void {
    if (projectId) {
      this.bumpStateGeneration(projectId);
      this.projectStateCache.delete(projectId);
      return;
    }
    this.cacheEpoch++;
    this.projectStateCache.clear();
  }

  /**
   * Serialize read-merge-write updates per project. ipcMain.handle runs
   * handlers concurrently, so two unqueued read-modify-write cycles for the
   * same projectId read the same snapshot and the last write silently reverts
   * the other's field. Returning null from the updater skips the save.
   *
   * Updates that arrive while one is already being applied are folded into a
   * single batch: each still runs, in order, against the previous one's result,
   * but the batch costs ONE save instead of one per update. The returned
   * promise still resolves only once that save is durable, and a failed save
   * rejects every caller whose update it carried.
   *
   * The one guarantee that narrowed: an updater now sees the previous update's
   * ACCEPTED state, which for a folded batch has not reached disk yet — before,
   * it always saw committed state. Three consequences worth knowing:
   *
   *   - An updater must not await another update for the SAME project. Its own
   *     batch cannot save until every updater in it has returned, so waiting on
   *     one of them — including one enqueued earlier — deadlocks. Enqueuing
   *     without awaiting is fine; it simply lands in a later batch.
   *   - Terminal validation runs once, over the batch's final state, not after
   *     every updater. Nothing invalid can reach disk either way, because the
   *     filter is a per-entry predicate over whatever is saved; what changed is
   *     that a mid-batch entry another updater goes on to repair is no longer
   *     dropped before that updater can see it.
   *   - Returning null means "I want no write", and such a caller resolves even
   *     if the batch's save fails. An updater that returns null because the
   *     state ALREADY satisfies it is making a claim about durability it cannot
   *     see, and should return the state instead so it shares the save's fate.
   *   - An updater must hand over the value it returns rather than keep hold of
   *     it. The queue may carry that object until the batch's save, so mutating
   *     it after returning changes what gets written. This was always racy —
   *     the old path serialized the returned object a microtask later — but the
   *     window is now the rest of the batch. Return a fresh value, or the
   *     object you were given; every caller here does one of those.
   */
  enqueueProjectStateUpdate(projectId: string, updater: ProjectStateUpdater): Promise<void> {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // The old chain hung `.then(cleanup, cleanup)` off the promise it returned,
    // which incidentally marked a rejection as handled. Callers that never
    // await (relocation fans several of these into allSettled) relied on that,
    // so keep it: this handler settles a derived promise, not the returned one,
    // and the caller still sees the rejection.
    void promise.catch(() => {});

    const entry: QueuedUpdate = { updater, resolve, reject };

    if (this.drainingProjects.has(projectId)) {
      // A batch is already applying. Wait behind it — with everything else that
      // arrives before it finishes, so the whole group costs one save.
      const pending = this.writeQueues.get(projectId);
      if (pending) pending.push(entry);
      else this.writeQueues.set(projectId, [entry]);
    } else {
      this.drainingProjects.add(projectId);
      // Claimed before the runner starts, and the batch handed straight to it:
      // nothing here depends on how much of `drainQueue` happens to run before
      // its first await.
      void this.drainQueue(projectId, [entry]);
    }

    return promise;
  }

  /**
   * Apply batches for one project, back to back, until nothing is waiting.
   *
   * A batch is frozen when the runner picks it up, so an update arriving later
   * can never postpone a save that is already due — the longest anything waits
   * is the batch in front of it, never a deadline that keeps moving. That is
   * why there is no flush ceiling here: there is no timer to starve.
   */
  private async drainQueue(projectId: string, firstBatch: QueuedUpdate[]): Promise<void> {
    try {
      let batch = firstBatch;
      for (;;) {
        // `runBatch` settles every entry itself and is not supposed to throw.
        // If it ever does, this catch keeps the runner alive: the alternative
        // is an exception unwinding out of a promise nobody awaits, leaving
        // this batch AND everything queued behind it pending forever.
        try {
          await this.runBatch(projectId, batch);
        } catch (error) {
          // Reaching here means `runBatch` has a hole. Entries it already
          // settled ignore this (a promise settles once); the rest get the
          // failure rather than hanging. Logged because an exception swallowed
          // to keep the runner alive is otherwise invisible.
          console.error(
            `[ProjectStateManager] Batch failed outside its own handling for project ${projectId}:`,
            error
          );
          for (const entry of batch) entry.reject(error);
        }
        const pending = this.writeQueues.get(projectId);
        // Nothing waiting. The `finally` below releases the claim in this same
        // synchronous step, so no enqueue can slip in between the two and be
        // left with no runner to pick it up.
        if (!pending) return;
        this.writeQueues.delete(projectId);
        batch = pending;
      }
    } finally {
      this.drainingProjects.delete(projectId);
    }
  }

  /**
   * Read once, apply every updater in order, save once.
   *
   * `runBatch` never throws: each caller's outcome is delivered through its own
   * promise, and a runner that died would strand every update behind it.
   */
  private async runBatch(projectId: string, batch: QueuedUpdate[]): Promise<void> {
    let existing: ProjectState | null;
    try {
      const read = await this.readProjectState(projectId);
      // Before any updater runs: they all treat null as "nothing saved yet".
      // This read's own answer counts, not just the shared flag, which a
      // concurrent read that did manage to parse the file may have cleared.
      if (read.unreadableInPlace) throw this.unreadableInPlaceError(projectId);
      this.assertNotUnreadableInPlace(projectId);
      existing = read.state;
    } catch (error) {
      for (const entry of batch) entry.reject(error);
      return;
    }

    // One update is by far the common case. Keep it on the original path so an
    // isolated write pays nothing at all for the batching machinery.
    const only = batch.length === 1 ? batch[0] : undefined;
    if (only) {
      try {
        const updated = await only.updater(existing);
        if (updated !== null) {
          await this.saveProjectState(projectId, updated);
        }
        only.resolve();
      } catch (error) {
        only.reject(error);
      }
      return;
    }

    let state = existing;
    let pendingSave: ProjectState | null = null;
    const outcomes: UpdateOutcome[] = [];

    for (const entry of batch) {
      try {
        // Every updater gets its own copy, including the first.
        //
        // An updater may mutate what it is handed and THEN throw or return
        // null, and that mutation has to be discarded — which is what happens
        // today, where each update reads its own copy and a declined write
        // simply abandons it. `shutdown.ts` and `projectSessionJournal.ts` both
        // mutate `state.terminals[n]` in place and return the same object, so
        // this is the live shape, not a hypothetical one.
        //
        // Handing the first updater the read's own clone would save a copy and
        // was tried: it lets a first updater that mutates and then declines
        // write straight through to the state the rest of the batch builds on.
        //
        // INSIDE the try: `state` is a previous updater's return value, which
        // is arbitrary caller data. A value structuredClone rejects (a function,
        // a proxy, a class with an unclonable field) throws here, and an escape
        // would kill the runner and leave every caller in this batch — and
        // everything queued behind it — pending forever.
        const input = this.cloneProjectState(state);
        const updated = await entry.updater(input);
        if (updated === null) {
          outcomes.push({ entry, kind: "noop" });
          continue;
        }
        // Stamp the id the state directory says, which is what the next updater
        // would have read back through the cache had this update saved on its
        // own. Deliberately NOT re-running terminal validation per step: the
        // save filters the batch's final state, and a filter is a per-entry
        // predicate, so no entry survives to disk that a per-step pass would
        // have dropped.
        state = updated.projectId === projectId ? updated : { ...updated, projectId };
        pendingSave = state;
        outcomes.push({ entry, kind: "wrote" });
      } catch (error) {
        outcomes.push({ entry, kind: "threw", error });
      }
    }

    let saveError: { error: unknown } | undefined;
    if (pendingSave) {
      try {
        // The last accepted result is the one object in the batch nothing else
        // re-copies: every earlier one was cloned to become the next updater's
        // input. Take an owned snapshot so a caller that kept a reference to
        // what it returned cannot change what gets written after the fact.
        await this.saveProjectState(projectId, this.cloneProjectState(pendingSave)!);
      } catch (error) {
        saveError = { error };
      }
    }

    for (const outcome of outcomes) {
      if (outcome.kind === "threw") {
        outcome.entry.reject(outcome.error);
      } else if (outcome.kind === "wrote" && saveError) {
        // Everything this save carried fails together — it is one write.
        outcome.entry.reject(saveError.error);
      } else {
        // A null updater asked for no write, so a failed one is not its failure.
        outcome.entry.resolve();
      }
    }
  }

  /**
   * Throws while the project's state.json is unreadable at its live path. Any
   * state a caller has for it was built on the null that read handed out, and
   * saving it would replace the only copy of the real one.
   */
  private assertNotUnreadableInPlace(projectId: string): void {
    if (this.unreadableInPlaceProjectIds.has(projectId)) {
      throw this.unreadableInPlaceError(projectId);
    }
  }

  private unreadableInPlaceError(projectId: string): AppError {
    return new AppError({
      code: "PROJECT_STATE_UNREADABLE",
      message: `State file for project ${projectId} could not be read or moved aside; leaving it untouched`,
    });
  }

  async saveProjectState(projectId: string, state: ProjectState): Promise<void> {
    const stateDir = getProjectStateDir(this.projectsConfigDir, projectId);
    if (!stateDir) {
      throw new Error(`Invalid project ID: ${projectId}`);
    }
    this.assertNotUnreadableInPlace(projectId);

    const filePath = stateFilePath(this.projectsConfigDir, projectId);
    if (!filePath) {
      throw new Error(`Invalid project ID: ${projectId}`);
    }

    const validatedState: ProjectState = {
      ...state,
      terminals: filterValidTerminalEntries(
        state.terminals,
        TerminalSnapshotSchema,
        `ProjectStore.saveProjectState(${projectId})`
      ),
    };

    const writePayload = {
      ...validatedState,
      _schemaVersion: PROJECT_STATE_SCHEMA_VERSION,
    };
    const jsonString = JSON.stringify(writePayload);
    const bytes = Buffer.byteLength(jsonString, "utf-8");

    const attemptSave = async (ensureDir: boolean): Promise<void> => {
      if (ensureDir) {
        await fs.mkdir(stateDir, { recursive: true });
      }
      await withPerformanceSpan(
        PERF_MARKS.PROJECT_STATE_WRITE,
        () => resilientAtomicWriteFile(filePath, jsonString, "utf-8"),
        { projectId, bytes }
      );
    };

    try {
      await attemptSave(false);
    } catch (error) {
      const isEnoent = error instanceof Error && "code" in error && error.code === "ENOENT";
      if (!isEnoent) {
        // A failed save may still have replaced the file — the atomic write
        // renames before it syncs the directory — so neither the cache nor a
        // read already in flight can be trusted to match disk any more.
        this.invalidateProjectStateCache(projectId);
        console.error(
          `[ProjectStateManager] Failed to save state for project ${projectId}:`,
          error
        );
        throw error;
      }

      try {
        await attemptSave(true);
      } catch (retryError) {
        this.invalidateProjectStateCache(projectId);
        console.error(
          `[ProjectStateManager] Failed to save state for project ${projectId}:`,
          retryError
        );
        throw retryError;
      }
    }

    // Stamp the id we actually saved under, so a cached read and a fresh disk
    // read agree. The disk path treats the state directory as authoritative, and
    // a caller passing a stale embedded id must not get a different answer just
    // because the cache happened to be warm. The bump retires any read still in
    // flight, which would otherwise land its older bytes on top of this.
    this.bumpStateGeneration(projectId);
    // What is at the live path now is what this save wrote, whatever a read
    // that overlapped it made of the file it replaced.
    this.markStateFileUsable(projectId);
    this.setProjectStateCache(projectId, { ...validatedState, projectId });
    // After the cache, so an observer that reads back through this manager sees
    // the state it was just handed rather than the previous one.
    this.notifyStatePersisted(projectId, validatedState);
  }

  async getProjectState(projectId: string): Promise<ProjectState | null> {
    return (await this.readProjectState(projectId)).state;
  }

  /**
   * The read behind {@link getProjectState}, also saying whether its null
   * stands in for a file that is still there. A cached answer never does: the
   * cache only holds what a read could use, a save wrote, or an absent file.
   */
  private async readProjectState(
    projectId: string
  ): Promise<{ state: ProjectState | null; unreadableInPlace: boolean }> {
    for (let attempt = 1; ; attempt++) {
      const cachedState = this.getCachedProjectState(projectId);
      if (cachedState !== undefined) {
        return { state: cachedState, unreadableInPlace: false };
      }

      const filePath = stateFilePath(this.projectsConfigDir, projectId);
      if (!filePath) {
        this.setProjectStateCache(projectId, null);
        return { state: null, unreadableInPlace: false };
      }

      // A save or clear that finishes while this read is out makes its bytes
      // older than what is now on disk. Caching them would hand the next queued
      // update a superseded state to write back (#13575), and returning them is
      // no better — `runBatch` is one of the callers. Read again instead, which
      // usually lands on the cache the save just published.
      const fence = this.captureReadFence(projectId);
      const read = await this.readProjectStateFromDisk(projectId, filePath, fence);
      // Checked again here: a save can land between the helper publishing and
      // this resuming, and the retry then serves the save's cached state.
      if (read.current && this.isReadCurrent(projectId, fence)) {
        return { state: read.state, unreadableInPlace: read.unreadableInPlace === true };
      }
      if (attempt >= PROJECT_STATE_READ_ATTEMPTS) {
        throw new Error(
          `Project state for ${projectId} kept changing during ${attempt} reads; refusing a stale result`
        );
      }
    }
  }

  /**
   * One disk read. Publishes to the cache — and quarantines a bad file — only
   * while `fence` is still current; `current: false` means the result was
   * superseded and nothing was published.
   */
  private async readProjectStateFromDisk(
    projectId: string,
    filePath: string,
    fence: ProjectStateReadFence
  ): Promise<{ state: ProjectState | null; current: boolean; unreadableInPlace?: true }> {
    const superseded = { state: null, current: false };
    // Nothing at the live path is authoritative emptiness: safe to cache and to
    // build a fresh state on.
    const publishNull = () => {
      if (!this.isReadCurrent(projectId, fence)) return superseded;
      this.markStateFileUsable(projectId);
      this.setProjectStateCache(projectId, null);
      return { state: null, current: true };
    };
    // The file is still there and this read could neither use nor move it:
    // null for display, but uncached so the next read goes back to disk, and
    // flagged so no save is built on it.
    const leaveInPlace = () => {
      this.unreadableInPlaceProjectIds.add(projectId);
      this.projectStateCache.delete(projectId);
      return { state: null, current: true, unreadableInPlace: true as const };
    };
    // Only a rename that succeeded makes the project empty. A failed one is not
    // retried until the cooldown passes, so a lock that outlasts
    // `resilientRename`'s budget doesn't cost every read that budget again.
    const quarantine = async (quarantinePath: string, describeMove: () => string) => {
      const retryAt = this.quarantineRetryAt.get(projectId);
      if (retryAt !== undefined && Date.now() < retryAt) return leaveInPlace();
      // Another read is already moving this file; a second rename can only fail.
      if (this.quarantinesInFlight.has(projectId)) return leaveInPlace();
      // Set before the rename so a save can't land while it retries.
      this.unreadableInPlaceProjectIds.add(projectId);
      this.quarantinesInFlight.add(projectId);
      markPerformance(PERF_MARKS.PROJECT_STATE_QUARANTINE, { projectId });
      let renameError: { error: unknown } | undefined;
      try {
        await resilientRename(filePath, quarantinePath);
      } catch (error) {
        renameError = { error };
      } finally {
        this.quarantinesInFlight.delete(projectId);
      }
      // ENOENT means something else already emptied the live path (a clear),
      // which is as good as moving it: nothing there is left to protect.
      if (renameError && errnoCode(renameError.error) !== "ENOENT") {
        this.quarantineRetryAt.set(projectId, Date.now() + PROJECT_STATE_QUARANTINE_RETRY_MS);
        console.error(
          `[ProjectStateManager] Failed to quarantine unreadable state for ${projectId}; leaving it in place:`,
          renameError.error
        );
        if (!this.isReadCurrent(projectId, fence)) {
          // Whatever superseded this read (a save that landed while the rename
          // retried) cached a state the block outlived, so the retry has to go
          // back to disk to learn whether the live file is usable now.
          this.projectStateCache.delete(projectId);
          return superseded;
        }
        return leaveInPlace();
      }
      // Lifted whether or not this read is still current: no save could fill
      // the live path while the rename held the block.
      this.markStateFileUsable(projectId);
      if (!renameError) {
        this.pendingQuarantines.set(projectId, quarantinePath);
        console.warn(`[ProjectStateManager] ${describeMove()}`);
      }
      return publishNull();
    };

    let content: string;
    try {
      content = await withPerformanceSpan(
        PERF_MARKS.PROJECT_STATE_READ,
        () => this.readStateFile(filePath),
        { projectId }
      );
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        return publishNull();
      }
      // Recorded first, so the orphan sweep can't trust this project's ids
      // whatever happens next.
      this.unreadableProjectIds.add(projectId);
      console.error(`[ProjectStateManager] Failed to read state for project ${projectId}:`, error);
      if (!this.isReadCurrent(projectId, fence)) return superseded;
      // A read errno says nothing about the bytes, so the file is never
      // quarantined as corrupt for one.
      return leaveInPlace();
    }

    try {
      const parsed = JSON.parse(content);

      const rawVersion = parsed._schemaVersion;
      const onDiskVersion =
        typeof rawVersion === "number" && Number.isInteger(rawVersion) && rawVersion >= 0
          ? rawVersion
          : 0;
      if (onDiskVersion > PROJECT_STATE_SCHEMA_VERSION) {
        // Record unreadability before touching disk: a future-version file
        // holds terminal ids this build can't parse, so its scrollback must
        // survive the orphan sweep even if the quarantine rename below fails.
        this.unreadableProjectIds.add(projectId);
        // A superseded read must not move the file: a save may have just
        // replaced it with one this build reads fine.
        if (!this.isReadCurrent(projectId, fence)) return superseded;
        // Avoid a deterministic destination so neither POSIX silently
        // clobbers a prior quarantine nor Windows throws EEXIST. A previously
        // quarantined .future-v{N} file is preserved with a timestamp suffix.
        let quarantinePath = `${filePath}.future-v${onDiskVersion}`;
        if (existsSync(quarantinePath)) {
          quarantinePath = `${quarantinePath}.${Date.now()}`;
        }
        // Not awaited inside this try: `quarantine` settles every outcome
        // itself, and none of them is a parse failure.
        return quarantine(
          quarantinePath,
          () =>
            `state.json for ${projectId} was written by a newer app (v${onDiskVersion} > v${PROJECT_STATE_SCHEMA_VERSION}); quarantined to ${quarantinePath}`
        );
      }

      // A present-but-non-array `terminals` field means the enumeration we can
      // recover is incomplete — we fall back to zero ids below, so this project
      // can't be trusted to gate the destructive orphan sweep any more than a
      // corrupt file could. Flag it. A missing or null field is a legitimately
      // empty project, not corruption, and must not flag. (Individual entries
      // that fail schema validation are dropped as genuine orphans — the
      // terminal won't be restored, so its scrollback is already dead.)
      if (parsed.terminals != null && !Array.isArray(parsed.terminals)) {
        this.unreadableProjectIds.add(projectId);
      }
      const rawTerminals = Array.isArray(parsed.terminals) ? parsed.terminals : [];
      const validTerminals = filterValidTerminalEntries(
        rawTerminals,
        TerminalSnapshotSchema,
        `ProjectStore.getProjectState(${projectId})`
      );

      const state: ProjectState = {
        // The state directory this was read from is the authority. An embedded
        // id can be stale — older builds copied the state dir wholesale when a
        // relocation minted a new id, leaving the previous id inside the file
        // (#11282) — and trusting it hands callers an id that no longer names
        // any project.
        projectId,
        activeWorktreeId: parsed.activeWorktreeId,
        sidebarWidth: typeof parsed.sidebarWidth === "number" ? parsed.sidebarWidth : 350,
        terminals: validTerminals,
        tabGroups: Array.isArray(parsed.tabGroups) ? parsed.tabGroups : undefined,
        terminalLayout: parsed.terminalLayout || undefined,
        focusMode: typeof parsed.focusMode === "boolean" ? parsed.focusMode : undefined,
        focusPanelState:
          parsed.focusPanelState &&
          typeof parsed.focusPanelState === "object" &&
          typeof parsed.focusPanelState.sidebarWidth === "number"
            ? {
                sidebarWidth: parsed.focusPanelState.sidebarWidth,
                diagnosticsOpen: Boolean(parsed.focusPanelState.diagnosticsOpen),
              }
            : undefined,
        terminalSizes:
          parsed.terminalSizes &&
          typeof parsed.terminalSizes === "object" &&
          !Array.isArray(parsed.terminalSizes)
            ? parsed.terminalSizes
            : undefined,
        draftInputs:
          parsed.draftInputs &&
          typeof parsed.draftInputs === "object" &&
          !Array.isArray(parsed.draftInputs)
            ? parsed.draftInputs
            : undefined,
        mruList: Array.isArray(parsed.mruList)
          ? parsed.mruList.filter((id: unknown): id is string => typeof id === "string")
          : undefined,
      };

      if (!this.isReadCurrent(projectId, fence)) return superseded;
      this.markStateFileUsable(projectId);
      // `state` was just built from parsed JSON and is shared with nothing, so
      // the cache can take it as-is and the caller gets the only other copy.
      this.cacheUnsharedProjectState(projectId, state);
      return { state: this.cloneProjectState(state), current: true };
    } catch (error) {
      // The bytes themselves are bad. Record it before the quarantine below so
      // a double fault — unreadable AND unrenameable — is still visible to the
      // sweep.
      this.unreadableProjectIds.add(projectId);
      console.error(`[ProjectStateManager] Failed to load state for project ${projectId}:`, error);
      if (!this.isReadCurrent(projectId, fence)) return superseded;
      const quarantinePath = `${filePath}.corrupted.${Date.now()}`;
      return quarantine(quarantinePath, () => `Corrupted state file moved to ${quarantinePath}`);
    }
  }

  private markStateFileUsable(projectId: string): void {
    if (this.quarantinesInFlight.has(projectId)) return;
    this.unreadableInPlaceProjectIds.delete(projectId);
    this.quarantineRetryAt.delete(projectId);
  }

  private async readStateFile(filePath: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fs.readFile(filePath, "utf-8");
      } catch (error) {
        const delay = PROJECT_STATE_READ_RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !isTransientReadError(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async getProjectStateWithRecovery(projectId: string): Promise<ProjectStateReadResult> {
    const { state, unreadableInPlace } = await this.readProjectState(projectId);
    const result: ProjectStateReadResult = { state };
    // Both can hold at once: an earlier file was moved aside, and the one a
    // save wrote since can't be read either.
    const quarantinedPath = this.pendingQuarantines.get(projectId);
    if (quarantinedPath !== undefined) {
      this.pendingQuarantines.delete(projectId);
      result.quarantinedPath = quarantinedPath;
    }
    if (unreadableInPlace) result.unreadableInPlace = true;
    return result;
  }

  /**
   * Whether this project's state.json existed but could not be read into a
   * complete terminal enumeration at any point this session (future-schema
   * quarantine, parse failure, or a non-ENOENT read error). Unlike
   * `getProjectStateWithRecovery`, this is a non-draining peek — reading it
   * never clears it — because destructive maintenance that gates on a complete
   * set of known ids must fail closed for the whole process lifetime, not just
   * until the recovery signal is consumed by hydration. A project that has
   * simply never persisted state (ENOENT) reads back false.
   */
  wasStateUnreadableThisSession(projectId: string): boolean {
    return this.unreadableProjectIds.has(projectId);
  }

  /**
   * Every workspace with a state directory on disk, registered or not: a
   * database recovered from an older backup can lack the row of a project whose
   * layout is still here. Throws when the directory can't be listed.
   */
  async listWorkspaceIdsOnDisk(): Promise<string[]> {
    try {
      return (await fs.readdir(this.projectsConfigDir)).filter(isValidWorkspaceStateId);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * Whether this workspace may have panels its state can't list: the file was
   * unreadable this session, or one moved aside on any launch is still kept.
   * Those are held for a while so a layout can be repaired and put back, and
   * what its panels stored has to be there when it is.
   */
  async mayHaveUnlistedPanels(projectId: string): Promise<boolean> {
    if (this.unreadableProjectIds.has(projectId)) return true;
    const stateDir = getProjectStateDir(this.projectsConfigDir, projectId);
    if (!stateDir) return false;
    try {
      const names = await fs.readdir(stateDir);
      return names.some((name) => /^state\.json\.(?:corrupted\.|future-v)/.test(name));
    } catch (error) {
      return errnoCode(error) !== "ENOENT";
    }
  }

  async clearProjectState(projectId: string): Promise<void> {
    const filePath = stateFilePath(this.projectsConfigDir, projectId);

    if (!filePath) {
      console.warn(`[ProjectStateManager] Invalid project ID: ${projectId}`);
      this.invalidateProjectStateCache(projectId);
      return;
    }

    // Invalidate cache eagerly: a failed unlink must not leave callers reading
    // a presumed-deleted state from the 60s TTL cache.
    this.invalidateProjectStateCache(projectId);

    try {
      await resilientUnlink(filePath);
      // Re-invalidate after the unlink completes: a concurrent getProjectState
      // racing the unlink could have re-read the still-present file and
      // repopulated the cache after our pre-unlink wipe.
      this.invalidateProjectStateCache(projectId);
      this.markStateFileUsable(projectId);
      // No state file is an answer, not an absence of one: the project restores
      // nothing, so anything derived from the terminals array is now a known
      // zero rather than unknown.
      this.notifyStatePersisted(projectId, null);
      if (process.env.DAINTREE_VERBOSE) {
        console.log(`[ProjectStateManager] Cleared state for project ${projectId}`);
      }
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (code === "ENOENT") {
        // Already absent, which is the state the caller asked for — same
        // authoritative emptiness as a successful unlink, and the same need to
        // retire a read that opened the file before it went.
        this.invalidateProjectStateCache(projectId);
        this.markStateFileUsable(projectId);
        this.notifyStatePersisted(projectId, null);
        return;
      }
      console.error(`[ProjectStateManager] Failed to clear state for ${projectId}:`, error);
      throw error;
    }
  }
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function isTransientReadError(error: unknown): boolean {
  const code = errnoCode(error);
  if (code === undefined) return false;
  return (
    TRANSIENT_READ_ERROR_CODES.has(code) ||
    (process.platform === "win32" && WIN32_TRANSIENT_READ_ERROR_CODES.has(code))
  );
}
