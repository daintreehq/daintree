import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const setDraftInputsMock = vi.hoisted(() =>
  vi.fn<
    (
      projectId: string,
      draftInputs: Record<string, string>,
      changedIds?: string[],
      removedIds?: string[]
    ) => Promise<void>
  >(() => Promise.resolve())
);

vi.mock("@/clients", () => ({
  projectClient: { setDraftInputs: setDraftInputsMock },
}));
vi.mock("@/utils/logger", () => ({ logError: vi.fn() }));

const { draftInputPersistence, LIVE_DRAFT_FLUSH_DELAY_MS, LIVE_DRAFT_FLUSH_MAX_WAIT_MS } =
  await import("../draftInputPersistence");
const { useTerminalInputStore } = await import("@/store/terminalInputStore");
const { setDriveLeaseSnapshot } = await import("@/services/terminal/inputGate");
const { noteDraftCutBySend } = await import("@/store/terminalInputStore");
const { isolatedComposerScope } = await import("@/lib/draftKey");
const { dropDeferredHostOwnedWrites } = await import("../hostOwnedWrites");

let projectSeq = 0;
const createdProjectIds: string[] = [];
function freshProjectId(): string {
  projectSeq += 1;
  const id = `proj-${projectSeq}`;
  createdProjectIds.push(id);
  return id;
}

function setDraft(projectId: string, terminalId: string, value: string): void {
  useTerminalInputStore.getState().setDraftInput(terminalId, value, projectId);
}

// Drain the microtask queue so a fire-and-forget flush's queued send actually
// reaches the mocked projectClient before we assert on it.
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  setDraftInputsMock.mockClear();
  setDraftInputsMock.mockImplementation(() => Promise.resolve());
  useTerminalInputStore.setState({ draftInputs: new Map() });
});

afterEach(async () => {
  // The persistence singleton's baselines accumulate across tests; flushAll
  // enumerates them, so drop this test's projects to keep tests isolated.
  await draftInputPersistence.whenIdle();
  for (const id of createdProjectIds) {
    draftInputPersistence.clearProject(id);
  }
  createdProjectIds.length = 0;
});

describe("draftInputPersistence.flushAll — close-time draft flush (#11352)", () => {
  it("persists a new draft as a changed key with no baseline", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "half-written prompt");

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    const [pid, drafts, changedIds, removedIds] = setDraftInputsMock.mock.calls[0]!;
    expect(pid).toBe(projectId);
    expect(drafts).toEqual({ t1: "half-written prompt" });
    expect(changedIds).toEqual(["t1"]);
    expect(removedIds).toEqual([]);
  });

  it("emits a removal tombstone when a hydrated draft is cleared, even though current is empty", async () => {
    const projectId = freshProjectId();
    // Simulate hydration priming the baseline from the on-disk record.
    draftInputPersistence.primeProject(projectId, { t1: "on disk" });
    // User clears it this session — the live map no longer holds it.
    // (No setDraft call; getProjectDraftInputs returns {}.)

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    const [pid, drafts, changedIds, removedIds] = setDraftInputsMock.mock.calls[0]!;
    expect(pid).toBe(projectId);
    expect(drafts).toEqual({});
    expect(changedIds).toEqual([]);
    expect(removedIds).toEqual(["t1"]);
  });

  it("does not write when the current drafts already equal the baseline", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "same");
    draftInputPersistence.primeProject(projectId, { t1: "same" });

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("advances the baseline on success so an unchanged re-flush is a no-op", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "v1");

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    // No new draft change, baseline advanced → still just the one write.
    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
  });

  it("leaves the baseline unchanged on failure so the next flush resends", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "retry-me");
    setDraftInputsMock.mockImplementationOnce(() => Promise.reject(new Error("boom")));

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    // First write rejected → baseline not advanced → resent.
    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    expect(setDraftInputsMock.mock.calls[1]![2]).toEqual(["t1"]);
  });

  it("still sends a clear of a draft whose save may have landed unacknowledged (#13283)", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "maybe saved");
    setDraftInputsMock.mockImplementationOnce(() => Promise.reject(new Error("answer lost")));
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    expect(setDraftInputsMock.mock.calls[1]).toEqual([projectId, {}, [], ["t1"]]);

    // Acknowledged, the removal is settled and not sent again.
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
  });

  it("knows the drafts it saved: acknowledged, still on their way, or with the answer lost (#18161)", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, {});
    const saved = (terminalId: string, text: string) =>
      draftInputPersistence.savedFromHere(projectId).get(terminalId)?.has(text) === true;
    setDraft(projectId, "t1", "acknowledged");
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    setDraft(projectId, "t2", "on its way");
    let answer!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (answer = () => reject(new Error("lost"))))
    );
    draftInputPersistence.flushAll();
    await flushMicrotasks();
    const whileOnItsWay = saved("t2", "on its way");
    const baselineWhileOnItsWay = draftInputPersistence.getBaseline(projectId);
    answer();
    await draftInputPersistence.whenIdle();
    expect(whileOnItsWay).toBe(true);
    expect(baselineWhileOnItsWay).toEqual({ t1: "acknowledged" });

    expect(saved("t1", "acknowledged")).toBe(true);
    expect(saved("t2", "on its way")).toBe(true);
    expect(saved("t1", "someone else's")).toBe(false);
    expect(saved("t3", "acknowledged")).toBe(false);

    // A read of the host's record settles what it holds.
    draftInputPersistence.rebaseProject(projectId, {});
    expect(saved("t1", "acknowledged")).toBe(false);
    expect(saved("t2", "on its way")).toBe(false);
  });

  it("removes a draft the project switch saved once it is cleared (#18161)", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, {});
    draftInputPersistence.noteOutgoingSave(projectId, { t1: "sent prompt" }, ["t1"]);
    expect(draftInputPersistence.savedFromHere(projectId).get("t1")?.has("sent prompt")).toBe(true);

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledWith(projectId, {}, [], ["t1"]);
    expect(draftInputPersistence.savedFromHere(projectId).size).toBe(0);
  });

  it("keeps a switch's save recorded after an earlier removal that is answered later (#18161)", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, { t1: "earlier" });
    let answer!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (answer = resolve))
    );
    // The earlier draft's removal goes out.
    draftInputPersistence.flushAll();
    await flushMicrotasks();
    // A new draft is typed and the switch saves it before that answer arrives.
    draftInputPersistence.noteOutgoingSave(projectId, { t1: "sent prompt" }, ["t1"]);
    answer();
    await draftInputPersistence.whenIdle();

    expect(draftInputPersistence.savedFromHere(projectId).get("t1")?.has("sent prompt")).toBe(true);
    // Sent and cleared: the next flush still removes it.
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    expect(setDraftInputsMock).toHaveBeenLastCalledWith(projectId, {}, [], ["t1"]);
  });

  it("forgets what a cleared project's write was saving, even when its answer comes later", async () => {
    const projectId = freshProjectId();
    let answer!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (answer = resolve))
    );
    setDraft(projectId, "t1", "old");
    draftInputPersistence.flushAll();
    await flushMicrotasks();

    draftInputPersistence.clearProject(projectId);
    const afterClear = draftInputPersistence.savedFromHere(projectId).size;
    answer();
    await draftInputPersistence.whenIdle();
    expect(afterClear).toBe(0);
  });

  it("sends no removal for an unacknowledged save once another screen has driven (#13283)", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "maybe saved");
    setDraftInputsMock.mockImplementationOnce(() => Promise.reject(new Error("answer lost")));
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    // Another screen drove meanwhile: t1 on the host may be its newer draft.
    dropDeferredHostOwnedWrites("another screen took the project");
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
  });

  it("drops a flush queued before another screen drove the project (#13283)", async () => {
    const projectId = freshProjectId();
    let release!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve))
    );
    setDraft(projectId, "t1", "first");
    draftInputPersistence.flushAll();
    await flushMicrotasks();
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    draftInputPersistence.flushAll();

    dropDeferredHostOwnedWrites("another screen took the project");
    release();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
  });

  it("serializes overlapping same-project flushes so the second diffs against the advanced baseline", async () => {
    const projectId = freshProjectId();
    // Prime a baseline (as hydration would) so the project stays enumerable via
    // its baseline even after its only live draft is cleared.
    draftInputPersistence.primeProject(projectId, { t1: "seed" });
    let resolveFirst!: () => void;
    const firstSend = new Promise<void>((r) => {
      resolveFirst = r;
    });
    setDraftInputsMock.mockImplementationOnce(() => firstSend);

    setDraft(projectId, "t1", "draft");
    draftInputPersistence.flushAll(); // send #1 — stays pending
    await flushMicrotasks();
    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    expect(setDraftInputsMock.mock.calls[0]![2]).toEqual(["t1"]); // changedIds

    // Clear the draft and flush again BEFORE #1 resolves. Without the write
    // tail the second flush would diff against the original empty baseline and
    // omit the removal tombstone entirely.
    useTerminalInputStore.getState().setDraftInput("t1", "", projectId);
    draftInputPersistence.flushAll();
    await flushMicrotasks();
    expect(setDraftInputsMock).toHaveBeenCalledTimes(1); // queued behind #1

    resolveFirst();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    const [pid, drafts, changedIds, removedIds] = setDraftInputsMock.mock.calls[1]!;
    expect(pid).toBe(projectId);
    expect(drafts).toEqual({});
    expect(changedIds).toEqual([]);
    expect(removedIds).toEqual(["t1"]);
  });

  it("resumes a queued flush after the in-flight one rejects", async () => {
    const projectId = freshProjectId();
    let rejectFirst!: (e: Error) => void;
    const firstSend = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject;
    });
    setDraftInputsMock.mockImplementationOnce(() => firstSend);

    setDraft(projectId, "t1", "one");
    draftInputPersistence.flushAll(); // #1 pending
    await flushMicrotasks();

    setDraft(projectId, "t2", "two");
    draftInputPersistence.flushAll(); // queued behind #1
    await flushMicrotasks();
    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);

    rejectFirst(new Error("boom"));
    await draftInputPersistence.whenIdle();

    // #1 rejected → baseline unchanged; #2 proceeds and resends both drafts.
    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    expect(new Set(setDraftInputsMock.mock.calls[1]![2])).toEqual(new Set(["t1", "t2"]));
  });

  it("clearProject forgets a project's baseline so it is no longer enumerated", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, { t1: "on disk" });
    draftInputPersistence.clearProject(projectId);

    // With the baseline forgotten and no live drafts, flushAll has nothing to
    // enumerate for this project.
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("flushes each project independently", async () => {
    const projectA = freshProjectId();
    const projectB = freshProjectId();
    setDraft(projectA, "a1", "alpha");
    setDraft(projectB, "b1", "beta");

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    const byProject = new Map(setDraftInputsMock.mock.calls.map((c) => [c[0], c[1]]));
    expect(byProject.get(projectA)).toEqual({ a1: "alpha" });
    expect(byProject.get(projectB)).toEqual({ b1: "beta" });
  });
});

describe("draftInputPersistence.computeDelta / primeProject", () => {
  it("computes the delta a switch caller sends, diffed against the primed baseline", () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, { t1: "old", t2: "gone" });

    const delta = draftInputPersistence.computeDelta(projectId, { t1: "new", t3: "added" });
    expect(new Set(delta.changedIds)).toEqual(new Set(["t1", "t3"]));
    expect(delta.removedIds).toEqual(["t2"]);
  });

  it("does not overwrite an already-established baseline on a late prime", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "live");
    // First flush establishes baseline {t1:"live"}.
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    // A late hydration result must not clobber the acknowledged baseline.
    draftInputPersistence.primeProject(projectId, { t1: "stale-from-disk" });
    const delta = draftInputPersistence.computeDelta(projectId, { t1: "live" });
    expect(delta.changedIds).toEqual([]);
    expect(delta.removedIds).toEqual([]);
  });
});

describe("draftInputPersistence.rebaseProject", () => {
  it("replaces an established baseline, so a draft restored from a newer record and then sent is tombstoned", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, {});
    // A host snapshot this view adopted, carrying a draft the old baseline never had.
    draftInputPersistence.rebaseProject(projectId, { t1: "host draft" });
    setDraft(projectId, "t1", "host draft");
    setDraft(projectId, "t1", "");

    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    const [, , changedIds, removedIds] = setDraftInputsMock.mock.calls[0]!;
    expect(changedIds).toEqual([]);
    expect(removedIds).toEqual(["t1"]);
  });

  it("keeps a rebase made while a write was in flight, applying only that write's delta on top", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, {});
    let acknowledge!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (acknowledge = resolve))
    );
    setDraft(projectId, "t1", "mine");
    draftInputPersistence.flushAll();
    await flushMicrotasks();

    draftInputPersistence.rebaseProject(projectId, { t2: "restored from the host" });
    acknowledge();
    await draftInputPersistence.whenIdle();

    const delta = draftInputPersistence.computeDelta(projectId, { t1: "mine" });
    expect(delta.changedIds).toEqual([]);
    expect(delta.removedIds).toEqual(["t2"]);
  });

  it("re-reads the live drafts for a flush that was queued before a rebase, so restored drafts aren't deleted", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, {});
    let acknowledge!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (acknowledge = resolve))
    );
    setDraft(projectId, "t1", "mine");
    draftInputPersistence.flushAll(); // in flight
    await flushMicrotasks();
    draftInputPersistence.flushAll(); // queued behind it, snapshot {t1}

    // The host snapshot is applied while the second flush waits.
    draftInputPersistence.rebaseProject(projectId, { t1: "mine", t2: "restored" });
    setDraft(projectId, "t2", "restored");
    acknowledge();
    await draftInputPersistence.whenIdle();

    for (const [, , , removedIds] of setDraftInputsMock.mock.calls) {
      expect(removedIds).not.toContain("t2");
    }
  });
});

describe("draftInputPersistence.startLiveSync — drafts watchers can follow (#13283)", () => {
  type Lease = Parameters<typeof setDriveLeaseSnapshot>[0];
  let stop: (() => void) | null = null;

  function lease(projectId: string, drivingHere: boolean, held = true): Lease {
    return {
      projectId,
      holder: held
        ? {
            leaseId: 1,
            endpointId: "e1",
            clientId: "c1",
            clientName: "Laptop",
            isHostLocal: false,
            acquiredAt: 0,
          }
        : null,
      drivingHere,
      isHolderEndpoint: drivingHere,
      viewerIsHostLocal: false,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    stop = draftInputPersistence.startLiveSync();
  });

  afterEach(() => {
    stop?.();
    stop = null;
    setDriveLeaseSnapshot(null);
    vi.useRealTimers();
  });

  it("sends a driver's edit once typing pauses, as a delta", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, true));
    setDraft(projectId, "t1", "hel");
    setDraft(projectId, "t1", "hello");

    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_DELAY_MS - 1);
    expect(setDraftInputsMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    expect(setDraftInputsMock.mock.calls[0]).toEqual([projectId, { t1: "hello" }, ["t1"], []]);
  });

  it("sends at most the max wait behind while typing continues", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, true));
    let text = "";
    for (let elapsed = 0; elapsed < LIVE_DRAFT_FLUSH_MAX_WAIT_MS; elapsed += 100) {
      text += "x";
      setDraft(projectId, "t1", text);
      await vi.advanceTimersByTimeAsync(100);
    }
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
  });

  it("sends a sent or cleared draft's removal at once", async () => {
    const projectId = freshProjectId();
    draftInputPersistence.primeProject(projectId, { t1: "draft" });
    useTerminalInputStore.getState().restoreProjectDraftInputs(projectId, { t1: "draft" });
    setDriveLeaseSnapshot(lease(projectId, true));

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await vi.advanceTimersByTimeAsync(0);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    expect(setDraftInputsMock.mock.calls[0]).toEqual([projectId, {}, [], ["t1"]]);
  });

  it("sends a draft a send cut down at once, not after the typing pause", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, true));
    setDraft(projectId, "t1", "the prompt, and the next dictation");
    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_MAX_WAIT_MS);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    setDraft(projectId, "t1", "the next dictation");
    noteDraftCutBySend("t1", projectId);
    await vi.advanceTimersByTimeAsync(0);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([
      [projectId, { t1: "the next dictation" }, ["t1"], []],
    ]);
  });

  it("sends nothing for a view that only runs locally", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "local only");
    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_MAX_WAIT_MS * 2);
    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("sends nothing while nobody holds the project", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, true, false));
    setDraft(projectId, "t1", "unheld");
    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_MAX_WAIT_MS * 2);
    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("sends nothing from a view that watches", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, false));
    setDraft(projectId, "t1", "the driver's text, read back");
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_MAX_WAIT_MS * 2);
    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("drops a pending edit once another screen takes the project over", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, true));
    setDraft(projectId, "t1", "pending");
    setDriveLeaseSnapshot(lease(projectId, false));
    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_MAX_WAIT_MS * 2);
    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("stops following edits once disposed", async () => {
    const projectId = freshProjectId();
    setDriveLeaseSnapshot(lease(projectId, true));
    setDraft(projectId, "t1", "pending");
    stop?.();
    stop = null;
    setDraft(projectId, "t1", "pending more");
    await vi.advanceTimersByTimeAsync(LIVE_DRAFT_FLUSH_MAX_WAIT_MS * 2);
    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });
});

describe("draftInputPersistence — a sent draft's removal from a local view (#18161)", () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    stop = draftInputPersistence.startLiveSync();
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  async function saveAtHideEdge(projectId: string, text: string): Promise<void> {
    setDraft(projectId, "t1", text);
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();
  }

  it("sends a saved draft's removal as soon as a send clears it, with no hide edge after", async () => {
    const projectId = freshProjectId();
    await saveAtHideEdge(projectId, "the prompt");

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([[projectId, {}, [], ["t1"]]]);
  });

  it("sends the removal of a draft the switch carried, cleared by a send that lands after it", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "pressed just before the switch");
    const drafts = useTerminalInputStore.getState().getProjectDraftInputs(projectId);
    const { changedIds } = draftInputPersistence.computeDelta(projectId, drafts);
    draftInputPersistence.noteOutgoingSave(projectId, drafts, changedIds);

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([[projectId, {}, [], ["t1"]]]);
  });

  it("sends the removal once a save still in flight when the send cleared it lands", async () => {
    const projectId = freshProjectId();
    let answer!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (answer = resolve))
    );
    setDraft(projectId, "t1", "saved as the view was cached");
    draftInputPersistence.flushAll();
    await flushMicrotasks();

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    answer();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    expect(setDraftInputsMock.mock.calls[1]).toEqual([projectId, {}, [], ["t1"]]);
  });

  it("sends the removal when the composer is erased", async () => {
    const projectId = freshProjectId();
    await saveAtHideEdge(projectId, "typed, then deleted");

    setDraft(projectId, "t1", "");
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([[projectId, {}, [], ["t1"]]]);
  });

  it("sends nothing for a draft this view never saved", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "never left the view");

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("sends nothing when the drafts are reset in bulk, as Sleep and teardown do", async () => {
    const projectId = freshProjectId();
    await saveAtHideEdge(projectId, "kept for the next visit");

    useTerminalInputStore.getState().resetForProjectSwitch(projectId);
    useTerminalInputStore.getState().clearAllDraftInputs();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("stops sending removals once disposed", async () => {
    const projectId = freshProjectId();
    await saveAtHideEdge(projectId, "the prompt");
    stop?.();
    stop = null;

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });
});

describe("draftInputPersistence.resendOutgoingSaves — the cached edge after a switch (#18161)", () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    stop = draftInputPersistence.startLiveSync();
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  function captureSwitch(projectId: string): Record<string, string> {
    const drafts = useTerminalInputStore.getState().getProjectDraftInputs(projectId);
    const { changedIds } = draftInputPersistence.computeDelta(projectId, drafts);
    draftInputPersistence.noteOutgoingSave(projectId, drafts, changedIds);
    return drafts;
  }

  it("removes a prompt sent between the capture and main's save again, behind that save", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "sent between the capture and main's save");
    captureSwitch(projectId);
    // The send's removal goes, and is answered, before main saves the capture.
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([[projectId, {}, [], ["t1"]]]);
  });

  it("sends a draft still being written as it stands, and only the drafts the switch carried", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "first words");
    captureSwitch(projectId);
    setDraft(projectId, "t1", "first words, and more");
    setDraft(projectId, "t2", "typed after the switch");

    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
    const [, , changedIds, removedIds] = setDraftInputsMock.mock.calls[0]!;
    expect(changedIds).toEqual(["t1"]);
    expect(removedIds).toEqual([]);
    expect(setDraftInputsMock.mock.calls[0]![1].t1).toBe("first words, and more");
  });

  it("sends each capture once", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "kept");
    captureSwitch(projectId);

    draftInputPersistence.resendOutgoingSaves();
    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a switch that was answered without caching this view", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "still here");
    const capture = captureSwitch(projectId);
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    draftInputPersistence.forgetOutgoingSave(projectId, capture);
    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });

  it("keeps a newer switch's capture when an older, superseded switch is answered", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "pressed before both switches");
    const first = captureSwitch(projectId);
    captureSwitch(projectId);
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    draftInputPersistence.forgetOutgoingSave(projectId, first);
    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([[projectId, {}, [], ["t1"]]]);
  });

  it("sends a removal it couldn't send again at the next flush", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "sent between the capture and main's save");
    captureSwitch(projectId);
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();
    setDraftInputsMock.mockImplementationOnce(() => Promise.reject(new Error("main busy")));

    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    expect(setDraftInputsMock.mock.calls[1]).toEqual([projectId, {}, [], ["t1"]]);
  });

  it("keeps an earlier switch's capture when a later one is answered first", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "pressed before both switches");
    captureSwitch(projectId);
    const later = captureSwitch(projectId);
    draftInputPersistence.forgetOutgoingSave(projectId, later);
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([[projectId, {}, [], ["t1"]]]);
  });

  it("sends a cut-down draft again at the next flush when its forced write failed", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "the prompt, and the next dictation");
    captureSwitch(projectId);
    // What the send kept lands before main saves the whole capture.
    setDraft(projectId, "t1", "the next dictation");
    noteDraftCutBySend("t1", projectId);
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();
    setDraftInputsMock.mockImplementationOnce(() => Promise.reject(new Error("main busy")));

    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).toHaveBeenCalledTimes(2);
    expect(setDraftInputsMock.mock.calls[1]).toEqual([
      projectId,
      { t1: "the next dictation" },
      ["t1"],
      [],
    ]);
  });

  it("sends nothing once the view has rebased onto a newer record", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "captured");
    captureSwitch(projectId);
    useTerminalInputStore.getState().restoreProjectDraftInputs(projectId, {});
    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    draftInputPersistence.rebaseProject(projectId, {});

    draftInputPersistence.resendOutgoingSaves();
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
  });
});

describe("draftInputPersistence — what a send leaves goes up at once (#18161)", () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    stop = draftInputPersistence.startLiveSync();
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  it("leaves another pane's draft, such as a fleet's mirrored text, out of the removal", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "the primary's prompt");
    setDraft(projectId, "t2", "the follower's own draft");
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();
    setDraft(projectId, "t2", "the primary's prompt, mirrored");

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toHaveLength(1);
    const [, , changedIds, removedIds] = setDraftInputsMock.mock.calls[0]!;
    expect(changedIds).toEqual([]);
    expect(removedIds).toEqual(["t1"]);
    expect(draftInputPersistence.getBaseline(projectId)).toEqual({
      t2: "the follower's own draft",
    });
  });

  it("sends the words a send kept, in place of the whole draft it saved", async () => {
    const projectId = freshProjectId();
    setDraft(projectId, "t1", "the prompt, and the next dictation");
    draftInputPersistence.flushAll();
    await draftInputPersistence.whenIdle();
    setDraftInputsMock.mockClear();

    setDraft(projectId, "t1", "the next dictation");
    noteDraftCutBySend("t1", projectId);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock.mock.calls).toEqual([
      [projectId, { t1: "the next dictation" }, ["t1"], []],
    ]);
  });

  it("sends nothing for an isolated composer's draft, which no project keeps", async () => {
    const scope = isolatedComposerScope();
    draftInputPersistence.primeProject(scope, { t1: "a Canopy reply" });
    setDraft(scope, "t1", "a Canopy reply");

    useTerminalInputStore.getState().clearDraftInput("t1", scope);
    await draftInputPersistence.whenIdle();

    expect(setDraftInputsMock).not.toHaveBeenCalled();
    draftInputPersistence.clearProject(scope);
  });

  it("doesn't count a write still queued as saved when the host is read", async () => {
    const projectId = freshProjectId();
    let answerFirst!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (answerFirst = resolve))
    );
    setDraft(projectId, "t0", "on its way");
    draftInputPersistence.flushAll();
    await flushMicrotasks();
    setDraft(projectId, "t1", "queued behind it");
    draftInputPersistence.flushAll();

    expect(draftInputPersistence.savedFromHere(projectId).has("t1")).toBe(false);
    answerFirst();
    await draftInputPersistence.whenIdle();
  });

  it("sends the removal of a draft a queued write will save, after that write", async () => {
    const projectId = freshProjectId();
    let answerFirst!: () => void;
    setDraftInputsMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (answerFirst = resolve))
    );
    setDraft(projectId, "t0", "an earlier save, still on its way");
    draftInputPersistence.flushAll();
    await flushMicrotasks();
    // Queued behind the first: it hasn't gone out when the send clears it.
    setDraft(projectId, "t1", "the prompt");
    draftInputPersistence.flushAll();

    useTerminalInputStore.getState().clearDraftInput("t1", projectId);
    answerFirst();
    await draftInputPersistence.whenIdle();

    const last = setDraftInputsMock.mock.calls.at(-1)!;
    expect(last[2]).toEqual([]);
    expect(last[3]).toEqual(["t1"]);
    expect(draftInputPersistence.getBaseline(projectId)).toEqual({
      t0: "an earlier save, still on its way",
    });
  });
});
