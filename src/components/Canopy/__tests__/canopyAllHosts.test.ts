// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanopyCard, CanopyRestoreOutcome, CanopySnapshot } from "@shared/types/ipc/canopy";
import type { FleetRunRow, FleetSnapshot } from "@shared/types/ipc/fleet";

const invoke = vi.hoisted(() => vi.fn());
const onEvent = vi.hoisted(() => vi.fn((_handler: (event: unknown) => void) => () => {}));
const ownCalls = vi.hoisted(() => ({
  archive: vi.fn(() => Promise.resolve()),
  setShown: vi.fn(() => Promise.resolve()),
  searchScreens: vi.fn((_targets: unknown[]) => Promise.resolve(["t1"])),
  watchTerminal: vi.fn(() => Promise.resolve({ watchId: 1, snapshot: null })),
  unwatchTerminal: vi.fn(() => Promise.resolve()),
  terminalInput: vi.fn(() => Promise.resolve()),
  terminalResize: vi.fn((_watchId: number, _cols: number, _rows: number) => Promise.resolve()),
  terminalClaimSize: vi.fn((_watchId: number) => Promise.resolve()),
  setMode: vi.fn(() => Promise.resolve()),
  refresh: vi.fn(() => Promise.resolve()),
  setRead: vi.fn((): Promise<unknown> => Promise.resolve(null)),
  markAllRead: vi.fn((targets: Array<{ runId: string; spawnedAt: number; turn: number }>) =>
    Promise.resolve(
      targets.map((target) => ({
        ...target,
        readTurn: target.turn,
        markedUnreadAt: null,
        version: 2,
      }))
    )
  ),
  onTerminalData: vi.fn((_callback: (chunk: unknown) => void) => () => {}),
  restoreTrashed: vi.fn((runId: string, _target: unknown): Promise<CanopyRestoreOutcome> =>
    Promise.resolve({ runId })
  ),
  removeTrashed: vi.fn((_runId: string, _target: unknown) => Promise.resolve()),
  emptyTrash: vi.fn((targets: unknown[]) => Promise.resolve(targets.length)),
  trash: vi.fn((_runId: string, _target: unknown): Promise<number | null> => Promise.resolve(7)),
  untrash: vi.fn((_receipt: number) => Promise.resolve()),
  trashBatch: vi.fn((targets: Array<{ runId: string }>): Promise<unknown[]> =>
    Promise.resolve(targets.map((target) => ({ runId: target.runId, receipt: 11 })))
  ),
  untrashBatch: vi.fn((receipts: number[]): Promise<unknown[]> =>
    Promise.resolve(receipts.map((receipt) => ({ receipt })))
  ),
  readInputLines: vi.fn((targets: Array<{ runId: string }>): Promise<unknown[]> =>
    Promise.resolve(targets.map((target) => ({ runId: target.runId, state: "typed" })))
  ),
  readWorktrees: vi.fn((targets: Array<{ runId: string }>): Promise<unknown[]> =>
    Promise.resolve(
      targets.map((target) => ({ runId: target.runId, work: { kind: "unreadable" } }))
    )
  ),
}));

vi.mock("@/clients/canopyHostClient", () => ({
  canopyHostClient: { invoke, onEvent, release: vi.fn(() => Promise.resolve()) },
}));

import { TRASH_TTL_MS } from "@shared/config/trash";
import {
  allHostsKey,
  createAllHostsRoute,
  createTrashReceipts,
  hostAway,
  hostsWithCanopyOff,
  mergeHostReadings,
  parseAllHostsKey,
  type HostReading,
} from "../canopyAllHosts";

const SEARCH_LATENCY_MS = 5;

function run(runId: string, workspaceId = "ws"): FleetRunRow {
  return { runId, workspaceId, spawnedAt: 1, cwd: "/" } as FleetRunRow;
}

function fleet(runs: FleetRunRow[], over: Partial<FleetSnapshot> = {}): FleetSnapshot {
  return { runs, changedAt: 10, degraded: false, lastSuccessfulAt: 10, ...over };
}

function canopy(over: Partial<CanopySnapshot> = {}): CanopySnapshot {
  return {
    mode: "on",
    activated: true,
    dispositions: [],
    seen: [],
    reads: [],
    scope: null,
    active: true,
    busy: false,
    refreshedAt: 5,
    cards: [],
    glances: [],
    lastError: null,
    failedRuns: [],
    ...over,
  };
}

function cardFor(runId: string): CanopyCard {
  return {
    runId,
    spawnedAt: 1,
    revision: 1,
    category: "approval",
    confidence: 0.9,
    attentionProbability: 0.9,
    attentionScore: 95,
    priority: 95,
    stage: "described",
    wordsFromEarlierRead: false,
    priorityFromEarlierRead: false,
    wordsCategory: "approval",
    describing: false,
    task: null,
    headline: "Wants to run the migration",
    summary: null,
    question: "Do you want to proceed?",
    options: ["Yes", "No"],
    secretPrompt: false,
    risk: "none",
    riskReason: null,
    action: null,
    progress: null,
    steps: null,
    tests: "unknown",
    changes: "unknown",
    handledAt: null,
    activity: null,
    glance: { recap: null, said: null, doing: null, action: null },
    statusLine: null,
    contextLeft: null,
    stalledSince: null,
    observedAt: 1,
  };
}

describe("run keys", () => {
  it("round-trips ids whatever the host id holds", () => {
    for (const host of ["local", "a.b.c", "10.host", "x y", "*", ""]) {
      const key = allHostsKey(host, "term.1");
      expect(parseAllHostsKey(key)).toEqual({ hostId: host, id: "term.1" });
    }
  });

  it("keeps the same run id on two hosts apart", () => {
    expect(allHostsKey("a", "t1")).not.toBe(allHostsKey("b", "t1"));
  });

  it("refuses a bare id", () => {
    expect(parseAllHostsKey("t1")).toBeNull();
  });
});

describe("mergeHostReadings", () => {
  it("namespaces runs and workspaces so identical ids on two hosts both survive", () => {
    const readings: HostReading[] = [
      { hostId: "a", canopy: canopy(), fleet: fleet([run("t1")]), error: null },
      { hostId: "b", canopy: canopy(), fleet: fleet([run("t1")]), error: null },
    ];
    const { fleet: merged } = mergeHostReadings(readings);
    expect(merged!.runs.map((r) => r.runId)).toEqual([
      allHostsKey("a", "t1"),
      allHostsKey("b", "t1"),
    ]);
    expect(merged!.runs.map((r) => r.workspaceId)).toEqual([
      allHostsKey("a", "ws"),
      allHostsKey("b", "ws"),
    ]);
  });

  it("shows nothing a host still on the retired hosted service read", () => {
    const { canopy: merged } = mergeHostReadings([
      {
        hostId: "old",
        // A host from before #14448 says its tier in every snapshot.
        canopy: Object.assign(canopy({ cards: [cardFor("t1")] }), { tier: "free" }),
        fleet: fleet([run("t1")]),
        error: null,
      },
      {
        hostId: "new",
        canopy: canopy({ cards: [cardFor("t2")] }),
        fleet: fleet([run("t2")]),
        error: null,
      },
    ]);
    expect(merged!.cards.map((card) => card.runId)).toEqual([allHostsKey("new", "t2")]);
  });

  it("drops the refinements and failures of a host still on the hosted service", () => {
    const refined = {
      ...run("t1"),
      canopy: { kind: "not-asking" as const, readAt: 1, quote: null, seen: false },
    } as unknown as FleetRunRow;
    const readings: HostReading[] = [
      {
        hostId: "old",
        canopy: Object.assign(canopy({ lastError: "boom", failedRuns: ["t1"] }), { tier: "free" }),
        fleet: fleet([refined]),
        error: null,
      },
      {
        hostId: "new",
        canopy: canopy(),
        fleet: fleet([{ ...refined, runId: "t2" } as FleetRunRow]),
        error: null,
      },
    ];
    const { fleet: merged, canopy: snapshot } = mergeHostReadings(readings);
    const byId = new Map(merged!.runs.map((r) => [r.runId, r]));
    expect(byId.get(allHostsKey("old", "t1"))!.canopy).toBeUndefined();
    expect(byId.get(allHostsKey("new", "t2"))!.canopy).toBeDefined();
    expect(snapshot!.failedRuns).toEqual([]);
  });

  it("keys cards by host and drops the screen readings of a host that is off", () => {
    const card = cardFor("t1");
    const { canopy: merged } = mergeHostReadings([
      { hostId: "a", canopy: canopy({ cards: [card] }), fleet: fleet([run("t1")]), error: null },
      {
        hostId: "b",
        canopy: canopy({ activated: false, cards: [{ ...card }] }),
        fleet: fleet([run("t1")]),
        error: null,
      },
    ]);
    expect(merged!.cards.map((c) => c.runId)).toEqual([allHostsKey("a", "t1")]);
    expect(merged!.activated).toBe(true);
    expect(merged!.mode).toBe("on");
  });

  it("marks only the runs a host reports as failing, not its healthy neighbours", () => {
    const { canopy: merged } = mergeHostReadings([
      {
        hostId: "a",
        canopy: canopy({ lastError: "t2 failed", failedRuns: ["t2"] }),
        fleet: fleet([run("t1"), run("t2")]),
        error: null,
      },
      { hostId: "b", canopy: canopy(), fleet: fleet([run("t1")]), error: null },
    ]);
    expect(merged!.lastError).toBeNull();
    expect(merged!.failedRuns).toEqual([allHostsKey("a", "t2")]);
  });

  it("moves its scan marker when any host scans, whatever that host's clock", () => {
    const at = (a: number, b: number) =>
      mergeHostReadings([
        { hostId: "a", canopy: canopy({ refreshedAt: a }), fleet: null, error: null },
        { hostId: "b", canopy: canopy({ refreshedAt: b }), fleet: null, error: null },
      ]).canopy!.refreshedAt;
    expect(at(100, 50)).not.toBe(at(100, 60));
  });

  it("holds a host that has said nothing out of the list", () => {
    const { canopy: merged, fleet: mergedFleet } = mergeHostReadings([
      { hostId: "a", canopy: null, fleet: null, error: new Error("down") },
      { hostId: "b", canopy: canopy(), fleet: fleet([run("t1")]), error: null },
    ]);
    expect(mergedFleet!.runs).toHaveLength(1);
    expect(merged!.cards).toEqual([]);
  });

  it("lists runs of a host whose reader is off as observed, without a reader's placement", () => {
    const asked = { kind: "asked", quote: "Proceed?", readAt: 1, seen: false } as const;
    const wait = { stoppedAt: 1 };
    const placed = (runId: string): FleetRunRow => ({ ...run(runId), canopy: asked, wait });
    const merged = mergeHostReadings([
      {
        hostId: "a",
        canopy: canopy({ activated: false }),
        fleet: fleet([placed("r1")]),
        error: null,
      },
      { hostId: "b", canopy: canopy(), fleet: fleet([placed("r2")]), error: null },
    ]);
    const byKey = new Map(merged.fleet!.runs.map((r) => [r.runId, r]));
    expect(byKey.size).toBe(2);
    // The host that reads keeps its own reading; the one that doesn't is placed
    // by the fallback its own fleet sent.
    expect(byKey.get(allHostsKey("b", "r2"))).toMatchObject({ canopy: asked, wait });
    expect(byKey.get(allHostsKey("a", "r1"))?.canopy).toBeUndefined();
    expect(byKey.get(allHostsKey("a", "r1"))?.wait).toEqual(wait);
    expect([...merged.offRuns]).toEqual([allHostsKey("a", "r1")]);
  });

  it("keys every host's trash as the fleet's runs are, newest first across hosts", () => {
    const entry = (runId: string, trashedAt: number) => ({
      run: run(runId, "ws"),
      trashedAt,
      expiresAt: trashedAt + 20_000,
    });
    const { canopy: merged } = mergeHostReadings([
      { hostId: "a", canopy: canopy({ trash: [entry("t1", 10)] }), fleet: null, error: null },
      // The same run id on another host, trashed later; an older host has no trash field.
      { hostId: "b", canopy: canopy({ trash: [entry("t1", 20)] }), fleet: null, error: null },
      { hostId: "c", canopy: canopy(), fleet: null, error: null },
    ]);
    expect(merged?.trash?.map((item) => [item.run.runId, item.run.workspaceId])).toEqual([
      [allHostsKey("b", "t1"), allHostsKey("b", "ws")],
      [allHostsKey("a", "t1"), allHostsKey("a", "ws")],
    ]);
  });

  it("has no snapshots until some host has answered", () => {
    expect(mergeHostReadings([{ hostId: "a", canopy: null, fleet: null, error: null }])).toEqual({
      canopy: null,
      fleet: null,
      offRuns: new Set(),
    });
  });

  it("names the hosts that are off", () => {
    expect(
      hostsWithCanopyOff([
        { hostId: "a", canopy: canopy({ activated: false }), fleet: null, error: null },
        { hostId: "b", canopy: canopy(), fleet: null, error: null },
        { hostId: "c", canopy: null, fleet: null, error: null },
      ])
    ).toEqual(["a"]);
  });
});

describe("createAllHostsRoute", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    Object.values(ownCalls).forEach((fn) => fn.mockClear());
    // One-shot answers a failed test left queued must not answer the next test's calls.
    ownCalls.trash.mockReset();
    ownCalls.trashBatch.mockReset();
    Object.defineProperty(window, "electron", {
      value: { canopy: ownCalls },
      configurable: true,
      writable: true,
    });
  });

  it("sends a write to the owning host with the bare id and the incarnation", async () => {
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    await api.archive(allHostsKey("remote", "t1"), { spawnedAt: 7 });
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:archive", "t1", { spawnedAt: 7 });
    expect(ownCalls.archive).not.toHaveBeenCalled();
    await api.archive(allHostsKey("own", "t1"), { spawnedAt: 8 });
    expect(ownCalls.archive).toHaveBeenCalledWith("t1", { spawnedAt: 8 });
  });

  it("restores and empties a trash on the host holding each run, with bare ids", async () => {
    invoke.mockImplementation(async (_hostId: string, channel: string, runId?: unknown) =>
      channel === "canopy:restore-trashed" ? { runId: `resumed-${String(runId)}` } : 3
    );
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const target = { spawnedAt: 7, expiresAt: 99 };
    // The run that comes back is named as the inbox holds it: by its host.
    expect(await api.restoreTrashed(allHostsKey("remote", "t1"), target)).toEqual({
      runId: allHostsKey("remote", "resumed-t1"),
    });
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:restore-trashed", "t1", target);
    expect(ownCalls.restoreTrashed).not.toHaveBeenCalled();
    ownCalls.restoreTrashed.mockResolvedValueOnce({ open: { workspaceId: "p9" } });
    expect(await api.restoreTrashed(allHostsKey("own", "t1"), target)).toEqual({
      open: { workspaceId: allHostsKey("own", "p9") },
    });
    expect(ownCalls.restoreTrashed).toHaveBeenCalledWith("t1", target);
    await api.removeTrashed(allHostsKey("remote", "t4"), target);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:remove-trashed", "t4", target);
    await api.removeTrashed(allHostsKey("own", "t5"), target);
    expect(ownCalls.removeTrashed).toHaveBeenCalledWith("t5", target);

    const removed = await api.emptyTrash([
      { runId: allHostsKey("own", "t1"), ...target },
      { runId: allHostsKey("remote", "t2"), ...target },
    ]);
    expect(ownCalls.emptyTrash).toHaveBeenCalledWith([{ runId: "t1", ...target }]);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:empty-trash", [
      { runId: "t2", ...target },
    ]);
    // What each host says it removed, summed: one here, three there.
    expect(removed).toBe(4);

    // A host that refuses fails the whole: nothing is reported done that wasn't.
    invoke.mockRejectedValueOnce(new Error("offline"));
    await expect(
      api.emptyTrash([{ runId: allHostsKey("remote", "t2"), ...target }])
    ).rejects.toThrow("offline");
    await expect(
      api.emptyTrash([{ runId: allHostsKey("gone", "t3"), ...target }])
    ).rejects.toThrow();
  });

  it("trashes a mixed-host set on each run's own host, and Undo goes back to each", async () => {
    invoke.mockImplementation(async (_hostId: string, channel: string, arg: unknown) => {
      if (channel === "canopy:trash-batch") {
        return (arg as Array<{ runId: string }>).map((target) =>
          target.runId === "r2"
            ? { runId: "r2", error: "That agent isn't there any more." }
            : { runId: target.runId, receipt: 11 }
        );
      }
      if (channel === "canopy:untrash-batch") {
        return (arg as number[]).map((receipt) => ({ receipt }));
      }
      return undefined;
    });
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const outcomes = await api.trashBatch([
      { runId: allHostsKey("own", "o1"), spawnedAt: 1 },
      { runId: allHostsKey("remote", "r1"), spawnedAt: 2 },
      { runId: allHostsKey("remote", "r2"), spawnedAt: 3 },
    ]);
    expect(ownCalls.trashBatch).toHaveBeenCalledWith([{ runId: "o1", spawnedAt: 1 }]);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:trash-batch", [
      { runId: "r1", spawnedAt: 2 },
      { runId: "r2", spawnedAt: 3 },
    ]);
    const byKey = new Map(outcomes.map((outcome) => [outcome.runId, outcome]));
    expect(byKey.get(allHostsKey("remote", "r2"))).toEqual({
      runId: allHostsKey("remote", "r2"),
      error: "That agent isn't there any more.",
    });
    // Each trashed run gets a receipt of the route's own: two hosts number theirs alike.
    const own = byKey.get(allHostsKey("own", "o1"));
    const remote = byKey.get(allHostsKey("remote", "r1"));
    if (!own || !remote || !("receipt" in own) || !("receipt" in remote)) {
      throw new Error("expected both trashed");
    }
    expect(own.receipt).not.toBe(remote.receipt);

    const undone = await api.untrashBatch([own.receipt!, remote.receipt!]);
    // Each host gets back the receipt it gave, though both gave 11.
    expect(ownCalls.untrashBatch).toHaveBeenCalledWith([11]);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:untrash-batch", [11]);
    expect(undone.map((outcome) => outcome.receipt).sort()).toEqual(
      [own.receipt, remote.receipt].sort()
    );
    expect(undone.every((outcome) => outcome.error === undefined)).toBe(true);
    // Spent: a second Undo finds nothing to put back.
    const again = await api.untrashBatch([own.receipt!]);
    expect(again[0]?.error).toBeTruthy();
  });

  describe("trash receipts on a route left open", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["performance"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("sends a single or bulk Undo to its host up to the trash's lifetime", async () => {
      invoke.mockImplementation(async (_hostId: string, channel: string, arg: unknown) => {
        if (channel === "canopy:trash") return 21;
        if (channel === "canopy:trash-batch") {
          return (arg as Array<{ runId: string }>).map((target) => ({
            runId: target.runId,
            receipt: 22,
          }));
        }
        if (channel === "canopy:untrash-batch") {
          return (arg as number[]).map((receipt) => ({ receipt }));
        }
        return undefined;
      });
      const { api } = createAllHostsRoute("own", ["own", "remote"]);
      const single = await api.trash(allHostsKey("remote", "r1"), { spawnedAt: 1 });
      const [bulk] = await api.trashBatch([{ runId: allHostsKey("remote", "r2"), spawnedAt: 2 }]);
      if (single === null || !bulk || !("receipt" in bulk)) throw new Error("expected trashed");

      vi.advanceTimersByTime(TRASH_TTL_MS);
      await api.untrash(single);
      expect(invoke).toHaveBeenCalledWith("remote", "canopy:untrash", 21);
      expect(await api.untrashBatch([bulk.receipt!])).toEqual([{ receipt: bulk.receipt }]);
      expect(invoke).toHaveBeenCalledWith("remote", "canopy:untrash-batch", [22]);
    });

    it("keeps an Undo when the wall clock is set forward", async () => {
      vi.useFakeTimers({ toFake: ["performance", "Date"] });
      const { api } = createAllHostsRoute("own", ["own"]);
      const single = await api.trash(allHostsKey("own", "o1"), { spawnedAt: 1 });
      if (single === null) throw new Error("expected trashed");
      vi.setSystemTime(Date.now() + 60 * 60_000);
      await api.untrash(single);
      expect(ownCalls.untrash).toHaveBeenCalledWith(7);
    });

    it("lets an undo go once the host's trash has, without asking the host", async () => {
      const { api } = createAllHostsRoute("own", ["own"]);
      const single = await api.trash(allHostsKey("own", "o1"), { spawnedAt: 1 });
      const [bulk] = await api.trashBatch([{ runId: allHostsKey("own", "o2"), spawnedAt: 2 }]);
      if (single === null || !bulk || !("receipt" in bulk)) throw new Error("expected trashed");

      vi.advanceTimersByTime(TRASH_TTL_MS + 1);
      await expect(api.untrash(single)).rejects.toThrow("That terminal has left the trash.");
      expect(await api.untrashBatch([bulk.receipt!])).toEqual([
        { receipt: bulk.receipt, error: "That terminal has left the trash." },
      ]);
      expect(ownCalls.untrash).not.toHaveBeenCalled();
      expect(ownCalls.untrashBatch).not.toHaveBeenCalled();
    });

    it("puts back what a bulk Undo still can when some of it has lapsed", async () => {
      ownCalls.trashBatch
        .mockResolvedValueOnce([{ runId: "o1", receipt: 11 }])
        .mockResolvedValueOnce([{ runId: "o2", receipt: 12 }]);
      const { api } = createAllHostsRoute("own", ["own"]);
      const [old] = await api.trashBatch([{ runId: allHostsKey("own", "o1"), spawnedAt: 1 }]);
      vi.advanceTimersByTime(TRASH_TTL_MS);
      const [fresh] = await api.trashBatch([{ runId: allHostsKey("own", "o2"), spawnedAt: 2 }]);
      if (!old || !fresh || !("receipt" in old) || !("receipt" in fresh)) {
        throw new Error("expected trashed");
      }
      vi.advanceTimersByTime(1);
      const undone = await api.untrashBatch([old.receipt!, fresh.receipt!]);
      // Only the live one is asked for, by the receipt its host gave.
      expect(ownCalls.untrashBatch.mock.calls).toEqual([[[12]]]);
      expect(undone).toEqual([
        { receipt: old.receipt, error: "That terminal has left the trash." },
        { receipt: fresh.receipt },
      ]);
    });

    it("refuses the oldest undos and still sends the newest across many trashes on one route", async () => {
      const { api } = createAllHostsRoute("own", ["own"]);
      const singles: number[] = [];
      const bulks: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        ownCalls.trash.mockResolvedValueOnce(100 + i);
        ownCalls.trashBatch.mockResolvedValueOnce([{ runId: `b${i}`, receipt: 200 + i }]);
        const mine = await api.trash(allHostsKey("own", `o${i}`), { spawnedAt: i });
        const [bulk] = await api.trashBatch([{ runId: allHostsKey("own", `b${i}`), spawnedAt: i }]);
        if (mine === null || !bulk || !("receipt" in bulk)) throw new Error("expected trashed");
        singles.push(mine);
        bulks.push(bulk.receipt!);
        vi.advanceTimersByTime(5_000);
      }
      expect(ownCalls.trash).toHaveBeenLastCalledWith("o39", { spawnedAt: 39 });
      // The newest are still the host's to take back, by the receipts it gave them.
      await api.untrash(singles.at(-1)!);
      await api.untrashBatch([bulks.at(-1)!]);
      expect(ownCalls.untrash.mock.calls).toEqual([[139]]);
      expect(ownCalls.untrashBatch.mock.calls).toEqual([[[239]]]);
      // The first lapsed long ago: refused here, never sent.
      await expect(api.untrash(singles[0]!)).rejects.toThrow("That terminal has left the trash.");
      expect(await api.untrashBatch([bulks[0]!])).toEqual([
        { receipt: bulks[0], error: "That terminal has left the trash." },
      ]);
      expect(ownCalls.untrash).toHaveBeenCalledTimes(1);
      expect(ownCalls.untrashBatch).toHaveBeenCalledTimes(1);
    });

    it("holds exactly the receipts issued within the host's trash lifetime", () => {
      const book = createTrashReceipts();
      const step = 1_000;
      for (let i = 0; i < 200; i += 1) {
        book.issue(i % 2 === 0 ? "own" : "remote", i);
        expect(book.size).toBe(Math.min(i + 1, Math.floor(TRASH_TTL_MS / step) + 1));
        vi.advanceTimersByTime(step);
      }
    });

    it("keeps a receipt to the end of its lifetime and lets it go one moment after", () => {
      const book = createTrashReceipts();
      const first = book.issue("own", 5);
      vi.advanceTimersByTime(TRASH_TTL_MS);
      // Two hosts numbering alike still get receipts of their own.
      const second = book.issue("remote", 5);
      expect(second).not.toBe(first);
      expect(book.size).toBe(2);
      vi.advanceTimersByTime(1);
      const third = book.issue("own", 6);
      expect(book.size).toBe(2);
      expect(book.take(first)).toBeNull();
      expect(book.take(second)).toEqual(expect.objectContaining({ hostId: "remote", receipt: 5 }));
      // Spent once: a second take finds nothing.
      expect(book.take(second)).toBeNull();
      expect(book.size).toBe(1);
      // Lapsed with no issue since to prune it: taking it still lets it go.
      vi.advanceTimersByTime(TRASH_TTL_MS + 1);
      expect(book.take(third)).toBeNull();
      expect(book.size).toBe(0);
    });
  });

  it("says a host's refusal of a bulk trash for each of its runs, the other host's still going", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const outcomes = await api.trashBatch([
      { runId: allHostsKey("own", "o1"), spawnedAt: 1 },
      { runId: allHostsKey("remote", "r1"), spawnedAt: 2 },
      { runId: allHostsKey("gone", "g1"), spawnedAt: 3 },
    ]);
    const byKey = new Map(outcomes.map((outcome) => [outcome.runId, outcome]));
    expect(byKey.get(allHostsKey("own", "o1"))).toMatchObject({ receipt: expect.any(Number) });
    expect(byKey.get(allHostsKey("remote", "r1"))).toEqual({
      runId: allHostsKey("remote", "r1"),
      error: "offline",
    });
    expect(byKey.get(allHostsKey("gone", "g1"))).toMatchObject({ error: expect.any(String) });
  });

  it("reads input lines on each run's host, leaving a host that can't answer unread", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const readings = await api.readInputLines([
      { runId: allHostsKey("own", "o1"), spawnedAt: 1 },
      { runId: allHostsKey("remote", "r1"), spawnedAt: 2 },
    ]);
    expect(ownCalls.readInputLines).toHaveBeenCalledWith([{ runId: "o1", spawnedAt: 1 }]);
    expect(readings).toEqual([{ runId: allHostsKey("own", "o1"), state: "typed" }]);
  });

  it("reads worktrees on each run's host, leaving a host that can't answer, or doesn't know how, unread", async () => {
    const dirty = { kind: "observed", unpushedCommits: 0, changedEntries: 1, hiddenFromStatus: 0 };
    invoke.mockImplementation(async (hostId: string, _channel: string, targets: unknown) =>
      hostId === "remote"
        ? (targets as Array<{ runId: string }>).map((target) => ({
            runId: target.runId,
            work: dirty,
          }))
        : Promise.reject(new Error("No handler registered for 'canopy:read-worktrees'"))
    );
    const { api } = createAllHostsRoute("own", ["own", "remote", "old"]);
    const readings = await api.readWorktrees([
      { runId: allHostsKey("own", "t1"), spawnedAt: 1 },
      { runId: allHostsKey("remote", "t1"), spawnedAt: 2 },
      { runId: allHostsKey("old", "t1"), spawnedAt: 3 },
      { runId: allHostsKey("gone", "t1"), spawnedAt: 4 },
    ]);
    expect(ownCalls.readWorktrees).toHaveBeenCalledWith([{ runId: "t1", spawnedAt: 1 }]);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:read-worktrees", [
      { runId: "t1", spawnedAt: 2 },
    ]);
    expect(invoke).not.toHaveBeenCalledWith("gone", expect.anything(), expect.anything());
    // The same run id on two hosts keeps each host's answer under its own key.
    expect(readings).toEqual(
      expect.arrayContaining([
        { runId: allHostsKey("own", "t1"), work: { kind: "unreadable" } },
        { runId: allHostsKey("remote", "t1"), work: dirty },
      ])
    );
    expect(readings).toHaveLength(2);
  });

  it("refuses a run that isn't on a host shown", async () => {
    const { api } = createAllHostsRoute("own", ["own"]);
    await expect(api.archive(allHostsKey("gone", "t1"), { spawnedAt: 1 })).rejects.toThrow();
    await expect(api.archive("t1", { spawnedAt: 1 })).rejects.toThrow();
  });

  it("never turns Canopy on", async () => {
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    await expect(api.setMode("on")).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    expect(ownCalls.setMode).not.toHaveBeenCalled();
  });

  it("hands back a changed read mark under the key the inbox holds it by", async () => {
    const mark = {
      runId: "t1",
      spawnedAt: 4,
      turn: 2,
      readTurn: 2,
      markedUnreadAt: null,
      version: 3,
    };
    invoke.mockResolvedValue(mark);
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const after = await api.setRead(allHostsKey("remote", "t1"), { spawnedAt: 4 }, true, 2);
    expect(after).toEqual({ ...mark, runId: allHostsKey("remote", "t1") });
  });

  it("keeps the marks of the host that answered a bulk mark-read and names the host that didn't", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    const { api, markAllReadReport } = createAllHostsRoute("own", ["own", "remote"]);
    const targets = [
      { runId: allHostsKey("own", "o1"), spawnedAt: 1, turn: 3 },
      { runId: allHostsKey("remote", "r1"), spawnedAt: 2, turn: 4 },
    ];
    const report = await markAllReadReport(targets);
    expect(report.refused).toEqual(["remote"]);
    expect(report.marks.map((mark) => mark.runId)).toEqual([allHostsKey("own", "o1")]);
    expect(ownCalls.markAllRead).toHaveBeenCalledWith([{ runId: "o1", spawnedAt: 1, turn: 3 }]);
    await expect(api.markAllRead(targets)).resolves.toHaveLength(1);
  });

  it("names every host and carries the failure when no host answered a bulk mark-read", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    ownCalls.markAllRead.mockRejectedValueOnce(new Error("own offline"));
    const { api, markAllReadReport } = createAllHostsRoute("own", ["own", "remote"]);
    const targets = [
      { runId: allHostsKey("own", "o1"), spawnedAt: 1, turn: 3 },
      { runId: allHostsKey("remote", "r1"), spawnedAt: 2, turn: 4 },
    ];
    const report = await markAllReadReport(targets);
    expect(report).toMatchObject({ marks: [], refused: ["own", "remote"] });
    expect(report.failure).toEqual(new Error("own offline"));
    ownCalls.markAllRead.mockRejectedValueOnce(new Error("own offline"));
    await expect(api.markAllRead(targets)).rejects.toThrow("own offline");
  });

  it("is refused by the hosts it writes to as a whole, not reported as done", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    ownCalls.refresh.mockRejectedValueOnce(new Error("offline"));
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    await expect(api.refresh()).rejects.toThrow("offline");
    ownCalls.refresh.mockResolvedValueOnce(undefined);
    await expect(api.refresh()).resolves.toBeUndefined();
  });

  it("starts no search that was still queued when the panel closed", async () => {
    const answers: Array<() => void> = [];
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push(() => resolve([]));
        })
    );
    const hosts = ["h1", "h2", "h3", "h4"];
    const route = createAllHostsRoute("own", hosts);
    const pending = route.api.searchScreens(
      hosts.map((host) => ({ runId: allHostsKey(host, "t1"), spawnedAt: 1, terms: ["x"] }))
    );
    expect(invoke).toHaveBeenCalledTimes(3);
    route.close();
    answers.forEach((answer) => answer());
    await pending;
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("tells every host which of its rows are shown, none included", async () => {
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    await api.setShown([allHostsKey("own", "t1")]);
    expect(ownCalls.setShown).toHaveBeenCalledWith(["t1"]);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:set-shown", []);
  });

  it("asks each host about its own runs and keys the answers", async () => {
    invoke.mockImplementation((_host, channel) =>
      Promise.resolve(channel === "canopy:search-screens" ? ["t1"] : undefined)
    );
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const hits = await api.searchScreens([
      { runId: allHostsKey("own", "t1"), spawnedAt: 1, terms: ["x"] },
      { runId: allHostsKey("remote", "t1"), spawnedAt: 2, terms: ["x"], orTerms: [["y", "z"]] },
    ]);
    expect(ownCalls.searchScreens).toHaveBeenCalledWith([
      { runId: "t1", spawnedAt: 1, terms: ["x"] },
    ]);
    // A run's further alternatives reach its host with it.
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:search-screens", [
      { runId: "t1", spawnedAt: 2, terms: ["x"], orTerms: [["y", "z"]] },
    ]);
    expect(hits.sort()).toEqual([allHostsKey("own", "t1"), allHostsKey("remote", "t1")].sort());
  });

  it("keeps the other hosts' answers when one can't search", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    const { api } = createAllHostsRoute("own", ["own", "remote"]);
    const hits = await api.searchScreens([
      { runId: allHostsKey("own", "t1"), spawnedAt: 1, terms: ["x"] },
      { runId: allHostsKey("remote", "t1"), spawnedAt: 2, terms: ["x"] },
    ]);
    expect(hits).toEqual([allHostsKey("own", "t1")]);
  });

  it("tells a host that couldn't search from one that found nothing (#17594)", async () => {
    invoke.mockImplementation(async (host: string) => {
      if (host === "down") throw new Error("offline");
      return [];
    });
    const route = createAllHostsRoute("own", ["own", "quiet", "down"]);
    const outcomes = await route.searchScreens([
      { runId: allHostsKey("own", "t1"), spawnedAt: 1, terms: ["x"] },
      { runId: allHostsKey("quiet", "t1"), spawnedAt: 1, terms: ["x"] },
      { runId: allHostsKey("down", "t1"), spawnedAt: 1, terms: ["x"] },
      // A host this route doesn't show is never asked, nor said to have failed.
      { runId: allHostsKey("gone", "t1"), spawnedAt: 1, terms: ["x"] },
    ]);
    expect(outcomes).toEqual([
      { hostId: "own", runIds: [allHostsKey("own", "t1")] },
      { hostId: "quiet", runIds: [] },
      { hostId: "down", failed: true },
    ]);
    expect(invoke.mock.calls.map((call) => call[0])).not.toContain("gone");
  });

  it("says nothing of a search the panel closed on, its own or its hosts'", async () => {
    let ownAnswer: (ids: string[]) => void = () => {};
    ownCalls.searchScreens.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          ownAnswer = resolve;
        })
    );
    const refusals: Array<() => void> = [];
    invoke.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refusals.push(() => reject(new Error("offline")));
        })
    );
    const hosts = ["own", "h1", "h2", "h3"];
    const route = createAllHostsRoute("own", hosts);
    const pending = route.searchScreens(
      hosts.map((host) => ({ runId: allHostsKey(host, "t1"), spawnedAt: 1, terms: ["x"] }))
    );
    // Three at once: the fourth host is still queued when the panel closes.
    expect(invoke).toHaveBeenCalledTimes(2);
    route.close();
    route.open();
    ownAnswer(["t1"]);
    refusals.forEach((refuse) => refuse());
    await expect(pending).resolves.toEqual([]);
    expect(invoke.mock.calls.map((call) => call[0])).not.toContain("h3");
  });

  it("runs no more than three host searches at once", async () => {
    let live = 0;
    let peak = 0;
    invoke.mockImplementation(async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, SEARCH_LATENCY_MS));
      live -= 1;
      return [];
    });
    const hosts = ["h1", "h2", "h3", "h4", "h5", "h6"];
    const { api } = createAllHostsRoute("own", hosts);
    await api.searchScreens(
      hosts.map((host) => ({ runId: allHostsKey(host, "t1"), spawnedAt: 1, terms: ["x"] }))
    );
    expect(peak).toBeLessThanOrEqual(3);
    // Bounded, and every host still asked.
    expect(invoke).toHaveBeenCalledTimes(hosts.length);
  });

  it("watches one terminal at a time, on the host it is on, and renumbers the stream", async () => {
    invoke.mockResolvedValue({ watchId: 1, snapshot: null });
    const { terminalApi } = createAllHostsRoute("own", ["own", "remote"]);
    const own = await terminalApi.watchTerminal(allHostsKey("own", "t1"), { spawnedAt: 1 });
    const remote = await terminalApi.watchTerminal(allHostsKey("remote", "t1"), { spawnedAt: 1 });
    // The host that was being watched is released when the other is opened.
    expect(ownCalls.unwatchTerminal).toHaveBeenCalledTimes(1);
    expect(own.watchId).not.toBe(remote.watchId);
    await terminalApi.terminalInput(remote.watchId!, "x", true);
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:terminal-input", 1, "x", true);
    // A stale id of the old stream reaches nobody.
    await terminalApi.terminalInput(own.watchId!, "y");
    expect(ownCalls.terminalInput).not.toHaveBeenCalled();
  });

  it("sizes each run's terminal on its own host, freezing a pane here only for this machine's", async () => {
    invoke.mockResolvedValue({ watchId: 1, snapshot: null });
    const { terminalApi } = createAllHostsRoute("own", ["own", "remote"]);
    expect(terminalApi.ownSizedId?.(allHostsKey("own", "t1"))).toBe("t1");
    expect(terminalApi.ownSizedId?.(allHostsKey("remote", "t1"))).toBeNull();
    const own = await terminalApi.watchTerminal(allHostsKey("own", "t1"), { spawnedAt: 1 });
    await terminalApi.terminalResize(own.watchId!, 99, 30);
    expect(ownCalls.terminalResize).toHaveBeenCalledWith(expect.any(Number), 99, 30);
    const remote = await terminalApi.watchTerminal(allHostsKey("remote", "t1"), { spawnedAt: 1 });
    ownCalls.terminalResize.mockClear();
    await terminalApi.terminalResize(remote.watchId!, 99, 30);
    expect(ownCalls.terminalResize).not.toHaveBeenCalled();
    // By the host's own stream number, not the one the route gave the pane.
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:terminal-resize", 1, 99, 30);
  });

  it("takes the size back only on this machine: another host's hold answers to the drive lease", async () => {
    invoke.mockResolvedValue({ watchId: 1, snapshot: null });
    ownCalls.watchTerminal.mockResolvedValueOnce({ watchId: 41, snapshot: null });
    const { terminalApi } = createAllHostsRoute("own", ["own", "remote"]);
    const own = await terminalApi.watchTerminal(allHostsKey("own", "t1"), { spawnedAt: 1 });
    expect(own.watchId).not.toBe(41);
    await terminalApi.terminalClaimSize(own.watchId!);
    // By the host's own stream number, not the one the route gave the pane.
    expect(ownCalls.terminalClaimSize.mock.calls).toEqual([[41]]);

    const remote = await terminalApi.watchTerminal(allHostsKey("remote", "t1"), { spawnedAt: 1 });
    ownCalls.terminalClaimSize.mockClear();
    invoke.mockClear();
    await terminalApi.terminalClaimSize(remote.watchId!);
    expect(ownCalls.terminalClaimSize).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the host's word on sizing through the renumbered stream (#14497)", async () => {
    invoke.mockResolvedValue({ watchId: 7, snapshot: null, holdsSize: true });
    const { terminalApi } = createAllHostsRoute("own", ["own", "remote"]);
    const view = await terminalApi.watchTerminal(allHostsKey("remote", "t1"), { spawnedAt: 1 });
    expect(view.holdsSize).toBe(true);
  });

  it("lets go of a stream opened for a row that was left before the host answered", async () => {
    const answers = new Map<string, (view: unknown) => void>();
    invoke.mockImplementation(
      (host: string, channel: string) =>
        new Promise((resolve) => {
          if (channel === "canopy:watch-terminal") answers.set(host, resolve);
          else resolve(undefined);
        })
    );
    const { terminalApi } = createAllHostsRoute("own", ["own", "a", "b"]);
    const first = terminalApi.watchTerminal(allHostsKey("a", "t1"), { spawnedAt: 1 });
    const second = terminalApi.watchTerminal(allHostsKey("b", "t1"), { spawnedAt: 1 });
    answers.get("a")!({ watchId: 1, snapshot: null });
    expect((await first).watchId).toBeNull();
    expect(invoke).toHaveBeenCalledWith("a", "canopy:unwatch-terminal");
    answers.get("b")!({ watchId: 1, snapshot: null });
    const view = await second;
    expect(view.watchId).not.toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("b", "canopy:unwatch-terminal");
  });

  it("keeps output a host sent before its answer, under the renumbered stream", async () => {
    let send: (chunk: unknown) => void = () => {};
    ownCalls.onTerminalData.mockImplementationOnce((callback) => {
      send = callback;
      return () => {};
    });
    let answer: (view: { watchId: number; snapshot: null }) => void = () => {};
    ownCalls.watchTerminal.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const { terminalApi } = createAllHostsRoute("own", ["own"]);
    const seen: unknown[] = [];
    terminalApi.onTerminalData((chunk) => seen.push(chunk));
    const watching = terminalApi.watchTerminal(allHostsKey("own", "t1"), { spawnedAt: 1 });
    send({ kind: "data", watchId: 5, runId: "t1", data: "early" });
    answer({ watchId: 5, snapshot: null });
    const view = await watching;
    expect(seen).toEqual([
      { kind: "data", watchId: view.watchId, runId: allHostsKey("own", "t1"), data: "early" },
    ]);
    send({ kind: "data", watchId: 5, runId: "t1", data: "later" });
    expect(seen).toHaveLength(2);
  });

  it("does not release again a stream the panel already let go of", async () => {
    let answer: (view: unknown) => void = () => {};
    invoke.mockImplementation(
      (_host: string, channel: string) =>
        new Promise((resolve) => {
          if (channel === "canopy:watch-terminal") answer = resolve;
          else resolve(undefined);
        })
    );
    const { terminalApi } = createAllHostsRoute("own", ["own", "a"]);
    const watching = terminalApi.watchTerminal(allHostsKey("a", "t1"), { spawnedAt: 1 });
    await terminalApi.unwatchTerminal();
    answer({ watchId: 1, snapshot: null });
    expect((await watching).watchId).toBeNull();
    const unwatches = invoke.mock.calls.filter((call) => call[1] === "canopy:unwatch-terminal");
    expect(unwatches).toHaveLength(1);
  });

  it("opens the terminal again when its host's link comes back while it was opening", async () => {
    const handlers: Array<(event: unknown) => void> = [];
    onEvent.mockImplementationOnce((handler: (event: unknown) => void) => {
      handlers.push(handler);
      return () => {};
    });
    invoke.mockImplementation(() => new Promise(() => {}));
    const { terminalApi } = createAllHostsRoute("own", ["own", "a"]);
    const reopened = vi.fn();
    terminalApi.onResync(reopened);
    void terminalApi.watchTerminal(allHostsKey("a", "t1"), { spawnedAt: 1 });
    handlers.forEach((handler) => handler({ hostId: "a", kind: "resync" }));
    expect(reopened).toHaveBeenCalledTimes(1);
  });

  it("releases one pane's own stream by id, on its host by that host's id (#14454)", async () => {
    invoke.mockResolvedValue({ watchId: 3, snapshot: null });
    const { terminalApi } = createAllHostsRoute("own", ["own", "remote"]);
    const view = await terminalApi.watchTerminal(allHostsKey("remote", "t1"), { spawnedAt: 1 });
    invoke.mockClear();
    await terminalApi.unwatchTerminal(view.watchId! + 100);
    expect(invoke).not.toHaveBeenCalled();
    await terminalApi.unwatchTerminal(view.watchId!);
    expect(invoke.mock.calls).toEqual([["remote", "canopy:unwatch-terminal", 3]]);
  });

  it("releases every watched host on unwatch", async () => {
    invoke.mockResolvedValue({ watchId: 3, snapshot: null });
    const { terminalApi } = createAllHostsRoute("own", ["own", "remote"]);
    await terminalApi.watchTerminal(allHostsKey("remote", "t1"), { spawnedAt: 1 });
    await terminalApi.unwatchTerminal();
    expect(invoke).toHaveBeenCalledWith("remote", "canopy:unwatch-terminal");
  });
});

describe("hostAway", () => {
  const HANDSHAKE = {
    version: "1.0.0",
    commit: "abc",
    protocolVersion: 1,
    platform: "linux",
    arch: "x64",
  } as const;
  const DRIVER = {
    leaseId: 1,
    endpointId: "e",
    clientId: "c",
    clientName: "greg-mbp",
    isHostLocal: false,
    acquiredAt: 1,
  };

  it.each([
    ["the window's own host", null, true, false],
    ["a first dial", { status: "connecting", attempt: 1 }, false, false],
    ["a link down before anything was read", { status: "disconnected" }, false, false],
    ["a link up", { status: "connected", rttMs: 1, handshake: HANDSHAKE }, true, false],
    ["a link that failed", { status: "unreachable", lastSeenAt: null, detail: null }, false, true],
    ["a dial retried after one failed", { status: "connecting", attempt: 2 }, false, true],
    [
      "a link redialled after its agents were read",
      { status: "connecting", attempt: 1 },
      true,
      true,
    ],
    ["a link down after its agents were read", { status: "disconnected" }, true, true],
    [
      "a link refused for another build",
      {
        status: "version-mismatch",
        mismatch: { kind: "protocol", local: 2, remote: 1 },
        remote: HANDSHAKE,
      },
      true,
      false,
    ],
    ["a host driven from elsewhere", { status: "driven-elsewhere", driver: DRIVER }, false, false],
    [
      "a host driven from elsewhere once read",
      { status: "driven-elsewhere", driver: DRIVER },
      true,
      false,
    ],
  ] as const)("reads %s", (_case, connection, read, away) => {
    expect(hostAway(connection, read)).toBe(away);
  });
});
