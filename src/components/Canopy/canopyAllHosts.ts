import { canopyHostClient } from "@/clients/canopyHostClient";
import {
  hostRefusal,
  ownCanopyApi,
  ownCanopyTerminalApi,
  refusedOutcomes,
  remoteCanopyApi,
  remoteCanopyTerminalApi,
  type CanopyApi,
  type CanopyScreenSearch,
  type CanopyScreenSearchOutcome,
  type CanopyTerminalApi,
} from "./canopyHostSource";
import {
  readsWithHostedService,
  type CanopyReadMark,
  type CanopyScreenSearchTarget,
  type CanopySnapshot,
  type CanopyTerminalData,
  type CanopyTerminalView,
  type CanopyTrashOutcome,
  type CanopyUntrashOutcome,
} from "@shared/types/ipc/canopy";
import type { FleetSnapshot } from "@shared/types/ipc/fleet";
import { CANOPY_TRASH_LIMIT, TRASH_TTL_MS } from "@shared/config/trash";
import type { HostConnectionState, HostId } from "@shared/types/remoteHosts";

/**
 * The All hosts panel shows one list built from every host's own snapshot, so
 * a run is named by its host and its id there: ids are only unique on the host
 * that made them. The length prefix keeps the key readable back whatever the
 * host id holds.
 */
export function allHostsKey(hostId: HostId, id: string): string {
  return `${hostId.length}.${hostId}.${id}`;
}

export function parseAllHostsKey(key: string): { hostId: HostId; id: string } | null {
  const dot = key.indexOf(".");
  const length = Number(key.slice(0, dot));
  if (dot < 1 || !Number.isInteger(length)) return null;
  const hostEnd = dot + 1 + length;
  if (key[hostEnd] !== "." || key.length < hostEnd + 1) return null;
  return { hostId: key.slice(dot + 1, hostEnd), id: key.slice(hostEnd + 1) };
}

/** What one host says right now, kept apart from every other host's. */
export interface HostReading {
  hostId: HostId;
  canopy: CanopySnapshot | null;
  fleet: FleetSnapshot | null;
  error: unknown;
}

/**
 * A host All hosts leaves out as if it weren't listed: one that is off, asleep
 * or out of range is normal there, not a fault. That is a link that failed to
 * come up, a dial retried after one did, or a link gone after its agents were
 * read. A first dial is connecting, and a link up but refused (another build,
 * another driver) still says why.
 */
export function hostAway(connection: HostConnectionState | null, read: boolean): boolean {
  switch (connection?.status) {
    case "unreachable":
      return true;
    case "connecting":
      return read || connection.attempt > 1;
    case "disconnected":
      return read;
    default:
      return false;
  }
}

function keyed<T extends { runId: string }>(hostId: HostId, item: T): T {
  return { ...item, runId: allHostsKey(hostId, item.runId) };
}

/**
 * The hosts' readings as the one snapshot pair the inbox is built from. Only
 * derived: every host's own snapshot stays as it arrived, and a host that is
 * off, still connecting or unreachable adds only what it has said.
 */
export function mergeHostReadings(readings: readonly HostReading[]): {
  canopy: CanopySnapshot | null;
  fleet: FleetSnapshot | null;
  /** Runs on hosts whose reader is off: listed as observed, never as read. */
  offRuns: ReadonlySet<string>;
} {
  const loadedFleets = readings.filter((reading) => reading.fleet !== null);
  // A host still on the hosted service counts as off here: none of its readings
  // are shown, in its cards or in the refinements its fleet rows carry.
  const outdatedHosts = new Set(
    readings
      .filter((reading) => reading.canopy !== null && readsWithHostedService(reading.canopy))
      .map((reading) => reading.hostId)
  );
  // A host that is off reads nothing: its runs carry no reading's placement either.
  const unreadHosts = new Set(
    readings
      .filter((reading) => reading.canopy !== null && !reading.canopy.activated)
      .map((reading) => reading.hostId)
  );
  const offRuns = new Set<string>();
  const loadedCanopies = readings
    .filter((reading) => reading.canopy !== null)
    .map((reading) =>
      readsWithHostedService(reading.canopy!)
        ? { ...reading, canopy: { ...reading.canopy!, activated: false } }
        : reading
    );
  const fleet: FleetSnapshot | null =
    loadedFleets.length === 0
      ? null
      : {
          runs: loadedFleets.flatMap(({ hostId, fleet: snapshot }) =>
            snapshot!.runs.map(({ canopy: refinement, ...rest }) => {
              if (unreadHosts.has(hostId) || outdatedHosts.has(hostId)) {
                offRuns.add(allHostsKey(hostId, rest.runId));
              }
              return {
                ...rest,
                ...(refinement !== undefined &&
                !outdatedHosts.has(hostId) &&
                !unreadHosts.has(hostId)
                  ? { canopy: refinement }
                  : {}),
                runId: allHostsKey(hostId, rest.runId),
                workspaceId: allHostsKey(hostId, rest.workspaceId),
              };
            })
          ),
          changedAt: Math.max(...loadedFleets.map(({ fleet: snapshot }) => snapshot!.changedAt)),
          degraded: loadedFleets.some(({ fleet: snapshot }) => snapshot!.degraded),
          lastSuccessfulAt: loadedFleets.some(({ fleet: snapshot }) => !snapshot!.lastSuccessfulAt)
            ? null
            : Math.min(...loadedFleets.map(({ fleet: snapshot }) => snapshot!.lastSuccessfulAt!)),
        };
  if (loadedCanopies.length === 0) return { canopy: null, fleet, offRuns };

  // Only a host that is on has screens read; it is the one the open waits for.
  const reading = loadedCanopies.filter(({ canopy }) => canopy!.activated);
  const failedRuns: string[] = [];
  for (const { hostId, canopy } of loadedCanopies) {
    if (outdatedHosts.has(hostId)) continue;
    for (const runId of canopy!.failedRuns) failedRuns.push(allHostsKey(hostId, runId));
  }
  const refreshed = loadedCanopies.flatMap(({ canopy }) =>
    canopy!.refreshedAt === null ? [] : [canopy!.refreshedAt]
  );
  const canopy: CanopySnapshot = {
    mode: "on",
    activated: true,
    dispositions: loadedCanopies.flatMap(({ hostId, canopy: c }) =>
      c!.dispositions.map((item) => keyed(hostId, item))
    ),
    seen: loadedCanopies.flatMap(({ hostId, canopy: c }) =>
      c!.seen.map((item) => keyed(hostId, item))
    ),
    reads: loadedCanopies.flatMap(({ hostId, canopy: c }) =>
      c!.reads.map((item) => keyed(hostId, item))
    ),
    scope: null,
    active: reading.every(({ canopy: c }) => c!.active),
    busy: reading.some(({ canopy: c }) => c!.busy),
    // Hosts' clocks and scans are their own: any host scanning anew moves the sum.
    refreshedAt: refreshed.length === 0 ? null : refreshed.reduce((sum, at) => sum + at, 0),
    cards: loadedCanopies.flatMap(({ hostId, canopy: c }) =>
      c!.activated ? c!.cards.map((card) => keyed(hostId, card)) : []
    ),
    glances: loadedCanopies.flatMap(({ hostId, canopy: c }) =>
      c!.activated ? c!.glances.map((item) => keyed(hostId, item)) : []
    ),
    lastError: null,
    failedRuns,
    // Every host's trash, its runs keyed as the fleet's are, newest first across
    // hosts, as many as one host lists.
    trash: loadedCanopies
      .flatMap(({ hostId, canopy: c }) =>
        (c!.trash ?? []).map((entry) => ({
          ...entry,
          run: {
            ...entry.run,
            runId: allHostsKey(hostId, entry.run.runId),
            workspaceId: allHostsKey(hostId, entry.run.workspaceId),
          },
        }))
      )
      .sort(
        (a, b) =>
          b.trashedAt - a.trashedAt ||
          (a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0)
      )
      .slice(0, CANOPY_TRASH_LIMIT),
  };
  return { canopy, fleet, offRuns };
}

/** The hosts whose Canopy is known to be off: they add no screen readings. */
export function hostsWithCanopyOff(readings: readonly HostReading[]): HostId[] {
  return readings
    .filter((reading) => reading.canopy !== null && !reading.canopy.activated)
    .map((reading) => reading.hostId);
}

/** Screen searches running at once across hosts: each host's terminals are read on its own machine. */
export const SEARCH_CONCURRENCY = 3;

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  alive: () => boolean,
  run: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      // Work still queued when the panel closed must not open a host's viewer again.
      if (!alive()) {
        results[index] = { status: "rejected", reason: new Error("The panel closed.") };
        continue;
      }
      try {
        results[index] = { status: "fulfilled", value: await run(items[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * What the hosts that answered said. When none did, the failure is the
 * answer: a write every host refused is not a write that was made.
 */
function answered<R>(settled: readonly PromiseSettledResult<R>[]): R[] {
  const values = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const refused = settled.find((result) => result.status === "rejected");
  if (refused && values.length === 0) throw refused.reason;
  return values;
}

function groupByHost<T>(items: readonly T[], keyOf: (item: T) => string) {
  const groups = new Map<HostId, Array<{ item: T; id: string }>>();
  for (const item of items) {
    const parsed = parseAllHostsKey(keyOf(item));
    if (!parsed) continue;
    const group = groups.get(parsed.hostId);
    if (group) group.push({ item, id: parsed.id });
    else groups.set(parsed.hostId, [{ item, id: parsed.id }]);
  }
  return groups;
}

/**
 * The route's own trash receipts, each naming the host that trashed the run
 * and the receipt it gave. A host keeps its receipt for TRASH_TTL_MS from its
 * trash, which came before its answer reached here: one held here longer is
 * an Undo the host would refuse, so it is let go rather than kept for as long
 * as the panel stays open. Timed on the monotonic clock: a wall clock set
 * forward must not end an Undo the host still keeps.
 */
export function createTrashReceipts() {
  let last = 0;
  const held = new Map<number, { hostId: HostId; receipt: number; at: number }>();
  const lapsed = (at: number, now: number) => now - at > TRASH_TTL_MS;
  return {
    issue(hostId: HostId, receipt: number): number {
      const now = performance.now();
      for (const [mine, entry] of held) if (lapsed(entry.at, now)) held.delete(mine);
      const mine = ++last;
      held.set(mine, { hostId, receipt, at: now });
      return mine;
    },
    /** Spends a receipt: null when it was spent already or has lapsed. */
    take(mine: number): { hostId: HostId; receipt: number } | null {
      const entry = held.get(mine);
      if (!entry) return null;
      held.delete(mine);
      return lapsed(entry.at, performance.now()) ? null : entry;
    },
    get size() {
      return held.size;
    },
  };
}

const LEFT_THE_TRASH = "That terminal has left the trash.";

/** What a bulk mark-read did: the marks the hosts made, and the hosts that made none. */
export interface MarkAllReadReport {
  marks: CanopyReadMark[];
  /** Hosts whose call failed: their runs are still as they were. */
  refused: HostId[];
  /** The first failure, when no host answered at all. */
  failure?: unknown;
}

export interface AllHostsRoute {
  api: CanopyApi;
  /** `api.markAllRead`, and which hosts didn't answer. */
  markAllReadReport: (
    targets: Parameters<CanopyApi["markAllRead"]>[0]
  ) => Promise<MarkAllReadReport>;
  terminalApi: CanopyTerminalApi;
  /** Each host's screens searched on that host, its answer or its failure kept apart. */
  searchScreens: CanopyScreenSearch;
  /** The panel closed: searches and bulk calls still queued do not start. */
  close: () => void;
  open: () => void;
}

/**
 * The calls the inbox makes, sent to the host each run is on and to no other:
 * a key says whose run it is, and a write goes with the incarnation the panel
 * showed. The scope turns nothing on — `setMode` is refused.
 */
export function createAllHostsRoute(ownHostId: HostId, hostIds: readonly HostId[]): AllHostsRoute {
  const apiFor = (hostId: HostId): CanopyApi =>
    hostId === ownHostId ? ownCanopyApi : remoteCanopyApi(hostId);
  const terminalFor = (hostId: HostId): CanopyTerminalApi =>
    hostId === ownHostId ? ownCanopyTerminalApi : remoteCanopyTerminalApi(hostId);
  const known = new Set(hostIds);
  const unknownRun = () => Promise.reject(new Error("That run isn't on a host shown here."));

  const routed = <R>(
    key: string,
    call: (host: CanopyApi, id: string, hostId: HostId) => Promise<R>
  ): Promise<R> => {
    const parsed = parseAllHostsKey(key);
    if (!parsed || !known.has(parsed.hostId)) return unknownRun();
    return call(apiFor(parsed.hostId), parsed.id, parsed.hostId);
  };
  // A mark comes back named as the host knows it: the inbox holds it by key.
  const marked = (hostId: HostId, mark: CanopyReadMark | null) =>
    mark ? keyed(hostId, mark) : null;

  let closed = false;
  let session = 0;
  const aliveNow = () => {
    const mine = session;
    return () => !closed && mine === session;
  };

  const trashed = createTrashReceipts();

  const searchScreens: CanopyScreenSearch = async (targets) => {
    const groups = [...groupByHost(targets, (target) => target.runId)].filter(([hostId]) =>
      known.has(hostId)
    );
    const alive = aliveNow();
    const settled = await mapLimited(groups, SEARCH_CONCURRENCY, alive, ([hostId, group]) =>
      apiFor(hostId)
        .searchScreens(group.map(({ item, id }) => ({ ...item, runId: id })))
        .then((ids) => ids.map((id) => allHostsKey(hostId, id)))
    );
    // Work the closed panel never sent is no host's failure: nothing is said for it.
    if (!alive()) return [];
    return settled.map((result, index): CanopyScreenSearchOutcome =>
      result.status === "fulfilled"
        ? { hostId: groups[index]![0], runIds: result.value }
        : { hostId: groups[index]![0], failed: true }
    );
  };

  // The marks of the hosts that answered stand; a host that didn't is named so
  // the caller can say its runs were left unread. When none answered the
  // failure is the answer.
  const markAllReadReport = async (
    targets: Parameters<CanopyApi["markAllRead"]>[0]
  ): Promise<MarkAllReadReport> => {
    const groups = [...groupByHost(targets, (target) => target.runId)];
    const settled = await mapLimited(groups, SEARCH_CONCURRENCY, aliveNow(), ([hostId, group]) =>
      apiFor(hostId)
        .markAllRead(group.map(({ item, id }) => ({ ...item, runId: id })))
        .then((marks) => marks.map((mark): CanopyReadMark => keyed(hostId, mark)))
    );
    const refused = groups.flatMap(([hostId], index) =>
      settled[index]!.status === "rejected" ? [hostId] : []
    );
    const marks = settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
    const noneAnswered = refused.length > 0 && refused.length === settled.length;
    const first = settled.find((result) => result.status === "rejected");
    return {
      marks,
      refused,
      ...(noneAnswered && first?.status === "rejected" ? { failure: first.reason } : {}),
    };
  };

  const api: CanopyApi = {
    setShown: async (runIds) => {
      const groups = groupByHost(runIds, (key) => key);
      await Promise.allSettled(
        hostIds.map((hostId) =>
          apiFor(hostId).setShown((groups.get(hostId) ?? []).map(({ id }) => id))
        )
      );
    },
    setRead: (key, ...rest) =>
      routed(key, (host, id, hostId) => host.setRead(id, ...rest).then((m) => marked(hostId, m))),
    archive: (key, ...rest) =>
      routed(key, (host, id, hostId) => host.archive(id, ...rest).then((m) => marked(hostId, m))),
    unarchive: (key, ...rest) => routed(key, (host, id) => host.unarchive(id, ...rest)),
    reread: (key, ...rest) => routed(key, (host, id) => host.reread(id, ...rest)),
    runBranch: (key, ...rest) => routed(key, (host, id) => host.runBranch(id, ...rest)),
    rename: (key, ...rest) => routed(key, (host, id) => host.rename(id, ...rest)),
    markAllRead: async (targets) => {
      const report = await markAllReadReport(targets);
      if ("failure" in report) throw report.failure;
      return report.marks;
    },
    restoreReads: async (restores) => {
      const groups = groupByHost(restores, (restore) => restore.mark.runId);
      answered(
        await Promise.allSettled(
          [...groups].map(([hostId, group]) =>
            apiFor(hostId).restoreReads(
              group.map(({ item, id }) => ({ ...item, mark: { ...item.mark, runId: id } }))
            )
          )
        )
      );
    },
    refresh: async () => {
      answered(await Promise.allSettled(hostIds.map((hostId) => apiFor(hostId).refresh())));
    },
    // The hosts that answered: which couldn't is said by the route's own `searchScreens`.
    searchScreens: async (targets: CanopyScreenSearchTarget[]) =>
      (await searchScreens(targets)).flatMap((outcome) =>
        "runIds" in outcome ? outcome.runIds : []
      ),
    // A host that can't read its input lines leaves its runs unread.
    readInputLines: async (targets) => {
      const groups = groupByHost(targets, (target) => target.runId);
      const settled = await mapLimited(
        [...groups].filter(([hostId]) => known.has(hostId)),
        SEARCH_CONCURRENCY,
        aliveNow(),
        ([hostId, group]) =>
          apiFor(hostId)
            .readInputLines(group.map(({ item, id }) => ({ ...item, runId: id })))
            .then((readings) => readings.map((reading) => keyed(hostId, reading)))
      );
      return settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
    },
    // A host that can't read its worktrees, or doesn't know how, leaves its runs unread.
    readWorktrees: async (targets) => {
      const groups = groupByHost(targets, (target) => target.runId);
      const settled = await mapLimited(
        [...groups].filter(([hostId]) => known.has(hostId)),
        SEARCH_CONCURRENCY,
        aliveNow(),
        ([hostId, group]) =>
          apiFor(hostId)
            .readWorktrees(group.map(({ item, id }) => ({ ...item, runId: id })))
            .then((readings) => readings.map((reading) => keyed(hostId, reading)))
      );
      return settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
    },
    setMode: () => Promise.reject(new Error("Canopy is turned on one host at a time.")),
    // Each host trashes its own runs; a host that refuses or can't be reached
    // says so for each of its runs, and the others' still go.
    trashBatch: async (targets) => {
      const groups = groupByHost(targets, (target) => target.runId);
      const settled = await Promise.all(
        [...groups].map(async ([hostId, group]): Promise<CanopyTrashOutcome[]> => {
          const keys = group.map(({ item }) => item);
          if (!known.has(hostId)) {
            return refusedOutcomes(keys, new Error("That host isn't shown here."));
          }
          try {
            const outcomes = await apiFor(hostId).trashBatch(
              group.map(({ item, id }) => ({ ...item, runId: id }))
            );
            return outcomes.map((outcome): CanopyTrashOutcome => {
              const runId = allHostsKey(hostId, outcome.runId);
              if ("error" in outcome) return { runId, error: outcome.error };
              return { runId, receipt: trashed.issue(hostId, outcome.receipt) };
            });
          } catch (error) {
            return refusedOutcomes(keys, error);
          }
        })
      );
      return settled.flat();
    },
    trash: async (key, target) => {
      const parsed = parseAllHostsKey(key);
      if (!parsed || !known.has(parsed.hostId)) return unknownRun();
      const hostReceipt = await apiFor(parsed.hostId).trash(parsed.id, target);
      if (hostReceipt === null) return null;
      return trashed.issue(parsed.hostId, hostReceipt);
    },
    untrash: async (mine) => {
      const entry = trashed.take(mine);
      if (!entry) throw new Error(LEFT_THE_TRASH);
      await apiFor(entry.hostId).untrash(entry.receipt);
    },
    untrashBatch: async (receipts) => {
      const outcomes: CanopyUntrashOutcome[] = [];
      const byHost = new Map<HostId, Array<{ mine: number; receipt: number }>>();
      for (const mine of receipts) {
        const entry = trashed.take(mine);
        if (!entry) {
          outcomes.push({ receipt: mine, error: LEFT_THE_TRASH });
          continue;
        }
        const group = byHost.get(entry.hostId);
        if (group) group.push({ mine, receipt: entry.receipt });
        else byHost.set(entry.hostId, [{ mine, receipt: entry.receipt }]);
      }
      const settled = await Promise.all(
        [...byHost].map(async ([hostId, group]): Promise<CanopyUntrashOutcome[]> => {
          const mineOf = new Map(group.map(({ mine, receipt }) => [receipt, mine]));
          try {
            const answered = await apiFor(hostId).untrashBatch(group.map(({ receipt }) => receipt));
            return answered.flatMap((outcome) => {
              const mine = mineOf.get(outcome.receipt);
              return mine === undefined ? [] : [{ ...outcome, receipt: mine }];
            });
          } catch (error) {
            const reason = hostRefusal(error);
            return group.map(({ mine }) => ({ receipt: mine, error: reason }));
          }
        })
      );
      return [...outcomes, ...settled.flat()];
    },
    // What comes back is named as its host knows it: the inbox holds it by key.
    restoreTrashed: (key, ...rest) =>
      routed(key, (host, id, hostId) =>
        host
          .restoreTrashed(id, ...rest)
          .then((outcome) =>
            "runId" in outcome
              ? { runId: allHostsKey(hostId, outcome.runId) }
              : { open: { workspaceId: allHostsKey(hostId, outcome.open.workspaceId) } }
          )
      ),
    removeTrashed: (key, ...rest) => routed(key, (host, id) => host.removeTrashed(id, ...rest)),
    // Each host empties exactly the runs confirmed on it. Every host must
    // answer: a removal is never reported done where a host refused it.
    emptyTrash: async (targets) => {
      const groups = groupByHost(targets, (target) => target.runId);
      if ([...groups.keys()].some((hostId) => !known.has(hostId))) return unknownRun();
      const counts = await Promise.all(
        [...groups].map(([hostId, group]) =>
          apiFor(hostId).emptyTrash(group.map(({ item, id }) => ({ ...item, runId: id })))
        )
      );
      return counts.reduce((sum, count) => sum + count, 0);
    },
  };

  // One stream at a time: the selected row's. Its id is made here, since two
  // hosts number their watches alike.
  let watchSeq = 0;
  const watches = new Map<number, { hostId: HostId; raw: number; key: string }>();
  // Each opening or release is a generation: an answer from an older one is
  // not the stream the panel wants any more.
  let generation = 0;
  let wantedHost: HostId | null = null;
  const opening = new Map<HostId, number>();
  // Output a host sent between taking the watch and its answer reaching us.
  const early: Array<{ hostId: HostId; chunk: CanopyTerminalData }> = [];
  const EARLY_LIMIT = 4096;
  // Hosts whose early output outgrew the buffer: the stream has a gap only a new snapshot closes.
  const overflowed = new Set<HostId>();
  const resyncListeners = new Set<() => void>();
  const forgetEarly = (hostId?: HostId) => {
    for (let i = early.length - 1; i >= 0; i -= 1) {
      if (hostId === undefined || early[i]!.hostId === hostId) early.splice(i, 1);
    }
  };
  const dropWatches = (except?: HostId) => {
    for (const [mine, watch] of watches) {
      if (watch.hostId === except) continue;
      watches.delete(mine);
      void terminalFor(watch.hostId)
        .unwatchTerminal()
        .catch(() => {});
    }
  };
  const watchOf = (mine: number) => watches.get(mine);

  const listeners = new Set<(chunk: CanopyTerminalData) => void>();
  const emit = (mine: number, key: string, chunk: CanopyTerminalData) => {
    for (const listener of listeners) listener({ ...chunk, watchId: mine, runId: key });
  };
  const forward = (hostId: HostId) => (chunk: CanopyTerminalData) => {
    for (const [mine, watch] of watches) {
      if (watch.hostId === hostId && watch.raw === chunk.watchId) {
        emit(mine, watch.key, chunk);
        return;
      }
    }
    if (!opening.has(hostId)) return;
    early.push({ hostId, chunk });
    if (early.length > EARLY_LIMIT) {
      early.shift();
      overflowed.add(hostId);
    }
  };
  let stopForwarding: (() => void) | null = null;

  const terminalApi: CanopyTerminalApi = {
    holdsSize: false,
    hostOf: (key) => parseAllHostsKey(key)?.hostId ?? ownHostId,
    ownSizedId: (key) => {
      const parsed = parseAllHostsKey(key);
      return parsed && parsed.hostId === ownHostId && known.has(ownHostId) ? parsed.id : null;
    },
    watchTerminal: async (key, target): Promise<CanopyTerminalView> => {
      const parsed = parseAllHostsKey(key);
      if (!parsed || !known.has(parsed.hostId)) return unknownRun();
      const mineGeneration = ++generation;
      wantedHost = parsed.hostId;
      dropWatches(parsed.hostId);
      // The host replaces its own watch, and may number the next like the last.
      for (const [id, watch] of watches) if (watch.hostId === parsed.hostId) watches.delete(id);
      forgetEarly(parsed.hostId);
      overflowed.delete(parsed.hostId);
      opening.set(parsed.hostId, (opening.get(parsed.hostId) ?? 0) + 1);
      let view: CanopyTerminalView;
      try {
        view = await terminalFor(parsed.hostId).watchTerminal(parsed.id, target);
      } finally {
        const left = (opening.get(parsed.hostId) ?? 1) - 1;
        if (left > 0) opening.set(parsed.hostId, left);
        else opening.delete(parsed.hostId);
      }
      if (mineGeneration !== generation) {
        // Overtaken while the host answered: nothing may keep streaming for it.
        if (!opening.has(parsed.hostId)) forgetEarly(parsed.hostId);
        // A release already sent for this stream stands; only another host's choice leaves it open.
        if (wantedHost !== null && wantedHost !== parsed.hostId) {
          void terminalFor(parsed.hostId)
            .unwatchTerminal()
            .catch(() => {});
        }
        return { watchId: null, snapshot: null };
      }
      if (view.watchId === null) return view;
      const mine = ++watchSeq;
      watches.set(mine, { hostId: parsed.hostId, raw: view.watchId, key });
      const rawId = view.watchId;
      for (let i = 0; i < early.length;) {
        const held = early[i]!;
        if (held.hostId === parsed.hostId && held.chunk.watchId === rawId) {
          early.splice(i, 1);
          emit(mine, key, held.chunk);
        } else {
          i += 1;
        }
      }
      if (overflowed.delete(parsed.hostId)) {
        // Output was lost before the answer: open again for a snapshot that has it.
        queueMicrotask(() => resyncListeners.forEach((listener) => listener()));
      }
      return { ...view, watchId: mine };
    },
    unwatchTerminal: async (mine?: number) => {
      // One pane's own stream: anything opened or opening since stays.
      if (mine !== undefined) {
        const watch = watches.get(mine);
        if (!watch) return;
        watches.delete(mine);
        await terminalFor(watch.hostId)
          .unwatchTerminal(watch.raw)
          .catch(() => {});
        return;
      }
      generation += 1;
      wantedHost = null;
      const hosts = new Set([...watches.values()].map((watch) => watch.hostId));
      for (const hostId of opening.keys()) hosts.add(hostId);
      watches.clear();
      forgetEarly();
      await Promise.allSettled([...hosts].map((hostId) => terminalFor(hostId).unwatchTerminal()));
    },
    terminalInput: (mine, data, typed) => {
      const watch = watchOf(mine);
      return watch
        ? terminalFor(watch.hostId).terminalInput(watch.raw, data, typed)
        : Promise.resolve();
    },
    terminalResize: (mine, cols, rows) => {
      const watch = watchOf(mine);
      return watch
        ? terminalFor(watch.hostId).terminalResize(watch.raw, cols, rows)
        : Promise.resolve();
    },
    terminalClaimSize: (mine) => {
      const watch = watchOf(mine);
      return watch ? terminalFor(watch.hostId).terminalClaimSize(watch.raw) : Promise.resolve();
    },
    terminalSubmit: (mine, text, imagePaths) => {
      const watch = watchOf(mine);
      return watch
        ? terminalFor(watch.hostId).terminalSubmit(watch.raw, text, imagePaths)
        : Promise.resolve();
    },
    terminalSendKey: (mine, key) => {
      const watch = watchOf(mine);
      return watch ? terminalFor(watch.hostId).terminalSendKey(watch.raw, key) : Promise.resolve();
    },
    submitReply: (key, target, text, imagePaths) => {
      const parsed = parseAllHostsKey(key);
      if (!parsed || !known.has(parsed.hostId)) return unknownRun();
      return terminalFor(parsed.hostId).submitReply(parsed.id, target, text, imagePaths);
    },
    answer: (key, target, label) => {
      const parsed = parseAllHostsKey(key);
      if (!parsed || !known.has(parsed.hostId)) return unknownRun();
      return terminalFor(parsed.hostId).answer(parsed.id, target, label);
    },
    onTerminalData: (callback) => {
      listeners.add(callback);
      if (stopForwarding === null) {
        const offs = hostIds.map((hostId) => terminalFor(hostId).onTerminalData(forward(hostId)));
        stopForwarding = () => offs.forEach((off) => off());
      }
      return () => {
        listeners.delete(callback);
        if (listeners.size === 0) {
          stopForwarding?.();
          stopForwarding = null;
        }
      };
    },
    onResync: (callback) => {
      resyncListeners.add(callback);
      const offs = hostIds
        .filter((hostId) => hostId !== ownHostId)
        .map((hostId) =>
          canopyHostClient.onEvent((event) => {
            if (event.hostId !== hostId || event.kind !== "resync") return;
            const streaming = [...watches.values()].some((watch) => watch.hostId === hostId);
            if (streaming || opening.has(hostId)) callback();
          })
        );
      return () => {
        resyncListeners.delete(callback);
        offs.forEach((off) => off());
      };
    },
  };
  return {
    api,
    markAllReadReport,
    terminalApi,
    searchScreens,
    close: () => {
      closed = true;
      session += 1;
    },
    open: () => {
      closed = false;
    },
  };
}
