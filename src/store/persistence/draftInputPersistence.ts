import { projectClient } from "@/clients";
import { subscribeDraftSettled, useTerminalInputStore } from "@/store/terminalInputStore";
import { computeRecordDelta, type IdArrayDelta } from "@shared/utils/layoutMerge";
import { logError } from "@/utils/logger";
import { getDriveLeaseSnapshot, subscribeDriveLeaseSnapshot } from "@/services/terminal/inputGate";
import { getHostOwnedStateEpoch, sendHostOwnedWrite } from "./hostOwnedWrites";
import { isolatedComposerScope } from "@/lib/draftKey";

/** Quiet time after a driver's last draft edit before it goes to the host. */
export const LIVE_DRAFT_FLUSH_DELAY_MS = 300;
/** The longest an edit waits while typing continues, so watchers keep up within a second. */
export const LIVE_DRAFT_FLUSH_MAX_WAIT_MS = 700;

/** Per terminal, the texts the host may hold because this view saved them. */
export type SavedDrafts = ReadonlyMap<string, ReadonlySet<string>>;

function projectRecord(drafts: Map<string, string>, projectId: string): Record<string, string> {
  const prefix = `${projectId}:`;
  const record: Record<string, string> = {};
  for (const [key, value] of drafts) {
    if (value && key.startsWith(prefix) && key.length > prefix.length) {
      record[key.slice(prefix.length)] = value;
    }
  }
  return record;
}

/**
 * The project this view drives while another screen may be watching it: a
 * lease is held, and this view holds it. Null for a view that only ever ran
 * locally (no lease), one nobody holds, and one that watches.
 */
function liveSyncedProject(): string | null {
  const lease = getDriveLeaseSnapshot();
  if (!lease || lease.holder === null || !lease.drivingHere) return null;
  return lease.projectId;
}

/**
 * Renderer-owned persistence for terminal draft inputs (#11352).
 *
 * Drafts (unsent compose text) live only in `terminalInputStore`. A project
 * switch relays them into outgoing state, but window/view teardown never
 * persisted them, so a half-written prompt was lost when the window closed.
 * This module flushes drafts once nobody can see the view (via `resource.ts`,
 * on main's cached edge or a hidden window) using the same merge-safe delta
 * contract the layout persistence uses for terminals/tab groups: the writer
 * sends what it changed relative to its last-acknowledged baseline so Main
 * merges concurrent writes from sibling windows of the same project instead of
 * clobbering them.
 *
 * The baseline (`persistedByProject`) is separate from the Zustand store on
 * purpose: a cleared/sent draft is dropped from the live map entirely, so a
 * removal tombstone can only be derived by diffing the current record against a
 * remembered prior key set. Keeping the baseline out of the store also means
 * `clearAllDraftInputs` can't accidentally erase the very key set that produces
 * those tombstones. Seed it from hydration via {@link primeProject}.
 */
class DraftInputPersistence {
  private readonly persistedByProject = new Map<string, Record<string, string>>();
  // Per-project write tail: each flush chains its delta computation and send
  // onto the previous write for the same project so the baseline advances in
  // send order and overlapping flushes never diff against a stale baseline
  // (mirrors PanelPersistence, #11350/#11352). Rejections are swallowed so a
  // failed write never blocks the next one.
  private readonly writeTailByProject = new Map<string, Promise<void>>();
  /** Bumped by each rebase, so a flush queued before one re-reads the drafts it would send. */
  private readonly rebaseEpochByProject = new Map<string, number>();
  /**
   * Drafts sent whose save may have landed without this view hearing so (its
   * answer was lost). A clear of one still has to go up as a removal, though
   * the acknowledged baseline never had it.
   */
  private readonly unackedByProject = new Map<
    string,
    { hostEpoch: number; drafts: Map<string, string> }
  >();
  /** The drafts a write that has gone out and not yet been answered is saving. */
  private readonly inFlightByProject = new Map<string, Record<string, string>>();
  /** The drafts of writes queued behind another, which haven't gone out yet. */
  private readonly queuedByProject = new Map<string, Set<Record<string, string>>>();
  /**
   * The drafts a project switch carried, until this view is cached. Main
   * queues the switch's save before it caches the view, so only a write sent
   * from then on is sure to land after it.
   */
  private readonly outgoingByProject = new Map<
    string,
    { drafts: Record<string, string>; ids: string[]; hostEpoch: number; rebaseEpoch: number }[]
  >();
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private liveMaxWaitTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Seed the last-persisted baseline from hydration, before drafts are restored
   * into the store. Primes even for an empty record so that clearing a
   * hydrated draft later produces a proper `removedIds` tombstone rather than
   * silently resurrecting on next load. Only primes if not already present so a
   * late hydration result can't overwrite an already-acknowledged live write.
   */
  primeProject(projectId: string, drafts: Record<string, string>): void {
    if (this.persistedByProject.has(projectId)) return;
    this.persistedByProject.set(projectId, { ...drafts });
  }

  /**
   * Replace an established baseline with what the store now holds, as read
   * back from it (a host snapshot this view just applied). Unlike
   * {@link primeProject} it always takes effect: a view that adopts a newer
   * saved record must diff against that record, or a draft it restored and
   * then cleared would never be tombstoned. A write still in flight lands on
   * top of this baseline when it is acknowledged.
   */
  rebaseProject(projectId: string, drafts: Record<string, string>): void {
    this.persistedByProject.set(projectId, { ...drafts });
    this.unackedByProject.delete(projectId);
    this.rebaseEpochByProject.set(projectId, (this.rebaseEpochByProject.get(projectId) ?? 0) + 1);
  }

  /**
   * The drafts the host may hold because this view saved them there: its last
   * acknowledged record, a save still waiting on its answer, and one whose
   * answer was lost. A host draft among them that this view no longer holds
   * was sent or cleared here, and its removal hasn't landed yet (#18161).
   * Matched by exact text, so another screen's different draft still shows.
   */
  savedFromHere(projectId: string): SavedDrafts {
    const drafts = new Map<string, Set<string>>();
    const add = (record: Iterable<[string, string]>) => {
      for (const [id, text] of record) {
        const texts = drafts.get(id) ?? new Set<string>();
        texts.add(text);
        drafts.set(id, texts);
      }
    };
    add(Object.entries(this.persistedByProject.get(projectId) ?? {}));
    add(Object.entries(this.inFlightByProject.get(projectId) ?? {}));
    add(this.getUnacked(projectId) ?? []);
    return drafts;
  }

  /**
   * Whether the host may hold a draft for `terminalId` because of this view:
   * {@link savedFromHere}, or a write queued that hasn't gone out yet. Not
   * part of what a host read is checked against: a write still queued when
   * another screen takes over never goes.
   */
  private mayHoldOnHost(projectId: string, terminalId: string): boolean {
    if (this.savedFromHere(projectId).has(terminalId)) return true;
    for (const queued of this.queuedByProject.get(projectId) ?? []) {
      if (terminalId in queued) return true;
    }
    return false;
  }

  /** A copy of the project's last-acknowledged baseline; undefined before one is primed. */
  getBaseline(projectId: string): Record<string, string> | undefined {
    const baseline = this.persistedByProject.get(projectId);
    return baseline ? { ...baseline } : undefined;
  }

  /**
   * Delta a caller outside this module (the synchronous project-switch outgoing
   * capture) should send so Main merges drafts by key instead of full-replacing
   * and clobbering a sibling window's drafts (#11352).
   */
  computeDelta(projectId: string, current: Record<string, string>): IdArrayDelta {
    return computeRecordDelta(this.persistedByProject.get(projectId) ?? {}, current);
  }

  /**
   * The project-switch capture sent these drafts with the switch, which no
   * answer acknowledges here. Held as possibly saved, so a send that clears
   * one afterwards still goes up as a removal, and a read of the host that
   * answers with it doesn't bring it back (#18161).
   */
  noteOutgoingSave(projectId: string, drafts: Record<string, string>, changedIds: string[]): void {
    const hostEpoch = getHostOwnedStateEpoch();
    this.markUnacked(projectId, hostEpoch, changedIds, drafts);
    if (changedIds.length === 0) return;
    // Each until its own switch is answered: one still unanswered can save
    // after a later one fails.
    const captures = this.outgoingByProject.get(projectId) ?? [];
    captures.push({
      drafts,
      ids: [...changedIds],
      hostEpoch,
      rebaseEpoch: this.rebaseEpochByProject.get(projectId) ?? 0,
    });
    this.outgoingByProject.set(projectId, captures);
  }

  /**
   * The switch that carried `drafts` was answered: main caches the view it
   * moves away from before it answers, and one that went elsewhere or failed
   * caches none, so they wait for no cached edge any more. Another switch's
   * capture stays.
   */
  forgetOutgoingSave(projectId: string, drafts: Record<string, string>): void {
    const captures = this.outgoingByProject.get(projectId)?.filter((c) => c.drafts !== drafts);
    if (captures?.length) this.outgoingByProject.set(projectId, captures);
    else this.outgoingByProject.delete(projectId);
  }

  /**
   * This view was cached, so main has queued the save of the drafts its
   * switch carried. A write this view sent after the capture may land on
   * either side of that save, and its answer can come after this edge, so
   * those drafts go up again as this view holds them now, whatever the
   * baseline says: a prompt sent in between is removed again (#18161). Skipped
   * once another screen drove the project or the view rebased onto a newer
   * record, where the capture is no longer this view's to repeat.
   */
  resendOutgoingSaves(): void {
    const state = useTerminalInputStore.getState();
    for (const [projectId, captures] of this.outgoingByProject) {
      const ids = new Set<string>();
      const held: Record<string, string> = {};
      for (const capture of captures) {
        if (capture.hostEpoch !== getHostOwnedStateEpoch()) continue;
        if (capture.rebaseEpoch !== (this.rebaseEpochByProject.get(projectId) ?? 0)) continue;
        for (const id of capture.ids) {
          ids.add(id);
          held[id] = capture.drafts[id]!;
        }
      }
      if (ids.size === 0) continue;
      this.flushProject(projectId, state.getProjectDraftInputs(projectId), {
        scope: ids,
        force: held,
      });
    }
    this.outgoingByProject.clear();
  }

  /**
   * Persist drafts for every project the store currently holds — plus any
   * project with a baseline or an unacknowledged save (so a project whose
   * drafts were all cleared still emits its tombstones). Called on view
   * teardown.
   */
  flushAll(): void {
    this.cancelLiveFlush();
    const state = useTerminalInputStore.getState();
    const projectIds = new Set<string>(state.getDraftProjectIds());
    for (const projectId of this.persistedByProject.keys()) {
      projectIds.add(projectId);
    }
    for (const projectId of this.unackedByProject.keys()) {
      projectIds.add(projectId);
    }
    for (const projectId of projectIds) {
      this.flushProject(projectId, state.getProjectDraftInputs(projectId));
    }
  }

  /**
   * `scope` limits the write to those drafts, leaving every other one as the
   * host has it. `force`, what the host may hold for them, sends each as the
   * view holds it, as a change or a removal, whatever the baseline says.
   */
  private flushProject(
    projectId: string,
    current: Record<string, string>,
    options: { scope?: ReadonlySet<string>; force?: Readonly<Record<string, string>> } = {}
  ): void {
    const { scope, force } = options;
    const inScope = (id: string) => scope === undefined || scope.has(id);
    // Snapshot synchronously — the map may mutate before the queued send runs.
    let snapshot = { ...current };
    const epoch = this.rebaseEpochByProject.get(projectId) ?? 0;
    const hostEpoch = getHostOwnedStateEpoch();
    const prior = this.writeTailByProject.get(projectId) ?? Promise.resolve();
    // Possibly saved from the moment it is queued, so a draft sent before it
    // goes out still sends its removal after it.
    const queued: Record<string, string> = {};
    for (const [id, text] of Object.entries(snapshot)) if (inScope(id)) queued[id] = text;
    const queuedHere = this.queuedByProject.get(projectId) ?? new Set();
    queuedHere.add(queued);
    this.queuedByProject.set(projectId, queuedHere);
    const unqueue = () => {
      queuedHere.delete(queued);
      if (queuedHere.size === 0 && this.queuedByProject.get(projectId) === queuedHere) {
        this.queuedByProject.delete(projectId);
      }
    };
    const run = prior
      .catch(() => {})
      .then(async () => {
        // A rebase landed while this waited: the snapshot predates what the
        // view restored, so diffing it against the new baseline would delete
        // those drafts. Send what the view holds now instead.
        if ((this.rebaseEpochByProject.get(projectId) ?? 0) !== epoch) {
          snapshot = { ...useTerminalInputStore.getState().getProjectDraftInputs(projectId) };
        }
        // Another screen drove the project since this was queued: the host's
        // drafts are its now, and this snapshot would write over them.
        if (getHostOwnedStateEpoch() !== hostEpoch) return;
        const delta = computeRecordDelta(this.persistedByProject.get(projectId) ?? {}, snapshot);
        const forced = force && scope !== undefined ? [...scope] : [];
        const changedIds = force
          ? forced.filter((id) => id in snapshot)
          : delta.changedIds.filter(inScope);
        const removedIds = force
          ? forced.filter((id) => !(id in snapshot))
          : delta.removedIds.filter(inScope);
        // Unanswered, a forced write leaves the host's copy of those drafts
        // unknown: the baseline stops vouching for them, and a removal stays
        // possibly saved, so the next diff sends each again.
        const holdForced = () => {
          if (!force) return;
          const baseline = { ...(this.persistedByProject.get(projectId) ?? {}) };
          for (const id of forced) delete baseline[id];
          this.persistedByProject.set(projectId, baseline);
          this.markUnacked(projectId, hostEpoch, removedIds, force);
        };
        for (const id of this.getUnacked(projectId)?.keys() ?? []) {
          if (inScope(id) && !(id in snapshot) && !removedIds.includes(id)) removedIds.push(id);
        }
        if (changedIds.length === 0 && removedIds.length === 0) {
          return;
        }
        const sent = snapshot;
        const saving: Record<string, string> = {};
        for (const id of changedIds) saving[id] = sent[id]!;
        const unackedAtSend = new Map(this.getUnacked(projectId) ?? []);
        try {
          const outcome = await sendHostOwnedWrite(
            `project-drafts:${projectId}`,
            () => {
              // From when it goes out: a write held back never reached the host.
              this.inFlightByProject.set(projectId, saving);
              return projectClient.setDraftInputs(projectId, sent, changedIds, removedIds);
            },
            // Re-read at replay: whatever the view holds then is the latest.
            () =>
              this.flushProject(
                projectId,
                useTerminalInputStore.getState().getProjectDraftInputs(projectId)
              )
          );
          // Not acknowledged: the baseline stays for the replay to diff against.
          if (outcome === "deferred") {
            this.markUnacked(projectId, hostEpoch, changedIds, sent);
            holdForced();
          }
          if (outcome !== "sent") return;
          // Settled only as this write left them: one recorded since (the
          // switch's capture) is a newer save that this answer doesn't cover.
          const unacked = this.getUnacked(projectId);
          for (const id of [...changedIds, ...removedIds]) {
            const text = unacked?.get(id);
            if (text !== undefined && (text === unackedAtSend.get(id) || text === saving[id])) {
              unacked?.delete(id);
            }
          }
          if (unacked?.size === 0) this.unackedByProject.delete(projectId);
          // The store merged exactly this delta, so apply it to the baseline as
          // it stands now: a rebase made while the write was in flight keeps
          // the keys this write didn't touch.
          const acknowledged = { ...(this.persistedByProject.get(projectId) ?? {}) };
          for (const id of changedIds) acknowledged[id] = snapshot[id]!;
          for (const id of removedIds) delete acknowledged[id];
          this.persistedByProject.set(projectId, acknowledged);
        } catch (error) {
          // Leave the baseline untouched so the next flush resends the
          // unacknowledged delta.
          this.markUnacked(projectId, hostEpoch, changedIds, snapshot);
          holdForced();
          logError("Failed to persist draft inputs", error);
          throw error;
        } finally {
          // Only its own: a project cleared meanwhile may have a newer write out.
          if (this.inFlightByProject.get(projectId) === saving) {
            this.inFlightByProject.delete(projectId);
          }
        }
      })
      .finally(unqueue);
    this.writeTailByProject.set(
      projectId,
      run.catch(() => {})
    );
    // Prevent an unhandled rejection warning for the background send.
    run.catch(() => {});
  }

  /**
   * While this view drives a project others may watch, send its draft edits
   * as they're made (#13283): debounced while typing, at most
   * {@link LIVE_DRAFT_FLUSH_MAX_WAIT_MS} behind, and at once when a draft is
   * sent or cleared, so a watcher never keeps showing it. Any view also sends
   * at once the removal of a draft it saved and then sent or cleared: left for
   * the next hide edge, it never goes if the view is destroyed first, as a
   * cached view is when evicted, and the next cold load restores the sent
   * prompt (#18161). Returns the disposer.
   */
  startLiveSync(): () => void {
    const offSettled = subscribeDraftSettled((terminalId, projectId) => {
      if (projectId !== undefined) this.flushSettledDraft(projectId, terminalId);
    });
    const offStore = useTerminalInputStore.subscribe((next, prev) => {
      if (next.draftInputs === prev.draftInputs) return;
      const projectId = liveSyncedProject();
      if (projectId === null) return;
      const before = projectRecord(prev.draftInputs, projectId);
      const after = projectRecord(next.draftInputs, projectId);
      const { changedIds, removedIds } = computeRecordDelta(before, after);
      if (removedIds.length > 0) {
        this.flushLive(projectId);
      } else if (changedIds.length > 0) {
        this.scheduleLiveFlush(projectId);
      }
    });
    // A view that stops driving can't save; a pending edit would be skipped.
    const offLease = subscribeDriveLeaseSnapshot(() => {
      if (liveSyncedProject() === null) this.cancelLiveFlush();
    });
    return () => {
      offSettled();
      offStore();
      offLease();
      this.cancelLiveFlush();
    };
  }

  /** Sends a settled draft as it now stands, if the host may hold an older one. */
  private flushSettledDraft(projectId: string, terminalId: string): void {
    // Kept apart from every project's drafts, and never saved with them.
    const isolated = isolatedComposerScope();
    if (projectId === isolated || projectId.startsWith(`${isolated}:`)) return;
    if (liveSyncedProject() === projectId) {
      // A driver's removal already goes at once; a cut-down draft would wait
      // for the typing debounce, which a view about to go may not see out.
      if (useTerminalInputStore.getState().getDraftInput(terminalId, projectId) !== "") {
        this.flushLive(projectId);
      }
      return;
    }
    if (!this.mayHoldOnHost(projectId, terminalId)) return;
    // Only this draft: another pane's may be a fleet's mirrored text for now,
    // not one to keep.
    this.flushProject(
      projectId,
      useTerminalInputStore.getState().getProjectDraftInputs(projectId),
      {
        scope: new Set([terminalId]),
      }
    );
  }

  private scheduleLiveFlush(projectId: string): void {
    if (this.liveTimer !== null) clearTimeout(this.liveTimer);
    this.liveTimer = setTimeout(() => this.flushLive(projectId), LIVE_DRAFT_FLUSH_DELAY_MS);
    this.liveMaxWaitTimer ??= setTimeout(
      () => this.flushLive(projectId),
      LIVE_DRAFT_FLUSH_MAX_WAIT_MS
    );
  }

  private flushLive(projectId: string): void {
    this.cancelLiveFlush();
    // Read when it goes: the lease may have moved, and the drafts be newer.
    if (liveSyncedProject() !== projectId) return;
    this.flushProject(projectId, useTerminalInputStore.getState().getProjectDraftInputs(projectId));
  }

  private cancelLiveFlush(): void {
    if (this.liveTimer !== null) clearTimeout(this.liveTimer);
    if (this.liveMaxWaitTimer !== null) clearTimeout(this.liveMaxWaitTimer);
    this.liveTimer = null;
    this.liveMaxWaitTimer = null;
  }

  /**
   * The project's possibly-saved drafts, while this view still holds what it
   * held when it saved them. Once another screen has driven the project, the
   * host's drafts are that screen's, and a removal sent for one would delete
   * its newer draft.
   */
  private getUnacked(projectId: string): Map<string, string> | undefined {
    const entry = this.unackedByProject.get(projectId);
    if (!entry) return undefined;
    if (entry.hostEpoch === getHostOwnedStateEpoch()) return entry.drafts;
    this.unackedByProject.delete(projectId);
    return undefined;
  }

  private markUnacked(
    projectId: string,
    hostEpoch: number,
    ids: readonly string[],
    sent: Record<string, string>
  ): void {
    if (ids.length === 0 || hostEpoch !== getHostOwnedStateEpoch()) return;
    const unacked = this.getUnacked(projectId) ?? new Map<string, string>();
    for (const id of ids) unacked.set(id, sent[id]!);
    this.unackedByProject.set(projectId, { hostEpoch, drafts: unacked });
  }

  /** Await all in-flight per-project writes. Primarily for tests. */
  async whenIdle(): Promise<void> {
    await Promise.all(this.writeTailByProject.values());
  }

  /**
   * Forget a project's persisted baseline and pending write tail. Recreation of
   * a project's deleted state file by a late teardown flush is prevented in Main
   * (the `setDraftInputs` handler skips a pure-removal write when no state
   * exists), so this is not required on the close/remove paths; it exists for
   * test cleanup and callers that need to reset a project's draft-flush state.
   */
  clearProject(projectId: string): void {
    this.persistedByProject.delete(projectId);
    this.inFlightByProject.delete(projectId);
    this.queuedByProject.delete(projectId);
    this.outgoingByProject.delete(projectId);
    this.writeTailByProject.delete(projectId);
    this.rebaseEpochByProject.delete(projectId);
    this.unackedByProject.delete(projectId);
  }
}

export const draftInputPersistence = new DraftInputPersistence();
