// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render as rtlRender, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { FleetSnapshot } from "@shared/types/ipc/fleet";
import type {
  CanopyInputLineReading,
  CanopyRunTarget,
  CanopySnapshot,
  CanopyTrashOutcome,
  CanopyUntrashOutcome,
  CanopyWorktreeReading,
} from "@shared/types/ipc/canopy";

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });

class ObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const originalScrollIntoView = Element.prototype.scrollIntoView;
beforeAll(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
});
afterAll(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: originalScrollIntoView,
    configurable: true,
  });
});

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn(async () => ({ ok: true })) },
}));
vi.mock("../CanopyTerminal", () => ({
  CanopyTerminal: () => <div data-canopy-terminal="" />,
}));
vi.mock("@/components/Terminal/HybridInputBar", () => ({ HybridInputBar: () => null }));
vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isMac: () => true,
}));

import { CanopyView } from "../CanopyView";
import { canopyTestFrame } from "./canopyTestFrame";
import { useCanopyStore } from "@/store/canopyStore";
import { useFleetSnapshotStore } from "@/store/fleetSnapshotStore";
import { useProjectStore } from "@/store/projectStore";
import { useTerminalInputStore } from "@/store/terminalInputStore";
import { useCanopyTrashReviewStore } from "@/store/canopyTrashReviewStore";
import { isolatedComposerScope } from "@/lib/draftKey";
import { __resetCanopySeenForTests } from "@/lib/canopySeen";
import { __resetCanopyPlaceForTests } from "../CanopyPlace";
import { bandLabel } from "@/lib/fleetAttention";

const NOW = Date.now();
const SPAWNED = NOW - 3_600_000;
/** Past the panel's wait on the typing before a search applies. */
const SEARCH_SETTLE_MS = 250;
/** Past a dialog's exit, when it gives the keyboard back. */
const DIALOG_CLOSED_MS = 400;

type Run = FleetSnapshot["runs"][number];

function run(runId: string, overrides: Partial<Run> = {}): Run {
  return {
    runId,
    workspaceId: "p1",
    spawnedAt: SPAWNED,
    cwd: "/repo",
    agentId: "claude",
    title: `Review ${runId}`,
    titleMode: "user",
    agentState: "waiting",
    waitingReason: "question",
    since: NOW - 60_000,
    ...overrides,
  };
}

const baseSnapshot: CanopySnapshot = {
  mode: "on",
  activated: true,
  dispositions: [],
  seen: [],
  reads: [],
  scope: null,
  active: true,
  busy: false,
  refreshedAt: NOW,
  cards: [],
  lastError: null,
  failedRuns: [],
  glances: [],
  trash: [],
};

function installElectron() {
  const canopy = {
    onSnapshotUpdated: vi.fn(() => () => {}),
    setActive: vi.fn(async () => baseSnapshot),
    refresh: vi.fn(async () => {}),
    trash: vi.fn(async (): Promise<number | null> => null),
    trashBatch: vi.fn(async (targets: CanopyRunTarget[]): Promise<CanopyTrashOutcome[]> =>
      targets.map((target, index) => ({ runId: target.runId, receipt: index + 1 }))
    ),
    untrash: vi.fn(async () => {}),
    untrashBatch: vi.fn(async (receipts: number[]): Promise<CanopyUntrashOutcome[]> =>
      receipts.map((receipt) => ({ receipt }))
    ),
    readInputLines: vi.fn(async (targets: CanopyRunTarget[]): Promise<CanopyInputLineReading[]> =>
      targets.map((target) => ({ runId: target.runId, state: "empty", mark: {} }))
    ),
    readWorktrees: vi.fn(async (targets: CanopyRunTarget[]): Promise<CanopyWorktreeReading[]> =>
      targets.map((target) => ({ runId: target.runId, work: { kind: "not-applicable" } }))
    ),
    restoreTrashed: vi.fn(async (runId: string) => ({ runId })),
    removeTrashed: vi.fn(async () => {}),
    emptyTrash: vi.fn(async (targets: unknown[]) => targets.length),
    reread: vi.fn(async () => {}),
    setShown: vi.fn(async () => {}),
    archive: vi.fn(async () => null),
    unarchive: vi.fn(async () => {}),
    markSeen: vi.fn(async () => {}),
    setRead: vi.fn(async () => null),
    markAllRead: vi.fn(async () => []),
    restoreReads: vi.fn(async () => {}),
    runBranch: vi.fn(async () => null),
    searchScreens: vi.fn(async () => [] as string[]),
    readAgentDirectory: vi.fn(async () => ({
      coverage: "ok" as const,
      observedAt: 1,
      complete: true,
      omitted: 0,
      entries: [],
    })),
    rename: vi.fn(async () => {}),
    setMode: vi.fn(async () => baseSnapshot),
  };
  Object.defineProperty(window, "electron", {
    value: {
      canopy,
      fleet: {
        parkRun: vi.fn(async () => {}),
        unparkRun: vi.fn(async () => {}),
        snoozeRun: vi.fn(async () => {}),
        unsnoozeRun: vi.fn(async () => {}),
      },
      terminal: { restore: vi.fn() },
      system: { openExternal: vi.fn() },
    },
    configurable: true,
    writable: true,
  });
  return canopy;
}

async function frames() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function open(runs: Run[], frame = canopyTestFrame()) {
  useFleetSnapshotStore.setState({
    snapshot: { runs, changedAt: NOW, degraded: false, lastSuccessfulAt: NOW },
  });
  useCanopyStore.setState({ isOpen: true, snapshot: baseSnapshot, mode: "on" });
  const canopy = installElectron();
  render(<CanopyView frame={frame} />);
  await frames();
  return canopy;
}

function searchInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>("[data-canopy-standalone] input[role=combobox]")!;
}

async function search(text: string) {
  await act(async () => {
    fireEvent.change(searchInput(), { target: { value: text } });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, SEARCH_SETTLE_MS));
  });
}

function trashResultsButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>("[data-canopy-trash-results]");
}

function reviewRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-bulk-trash-runs] > li")];
}

function ticked(row: HTMLElement): boolean {
  return row.querySelector("[role=checkbox]")?.getAttribute("aria-checked") === "true";
}

function dialogButton(name: string | RegExp): HTMLElement {
  return within(document.body).getByRole("button", { name, hidden: true });
}

/** Opens the review from the Inbox bar and lets the input-line checks land. */
async function openReview() {
  await act(async () => {
    fireEvent.click(trashResultsButton()!);
  });
  await frames();
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", ObserverStub);
  vi.stubGlobal("ResizeObserver", ObserverStub);
  __resetCanopySeenForTests();
  __resetCanopyPlaceForTests();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  useProjectStore.setState({
    projects: [
      { id: "p1", path: "/repo", name: "app", emoji: "🌳", lastOpened: NOW },
      { id: "p2", path: "/api", name: "api", emoji: "🧪", lastOpened: NOW - 1 },
    ],
  });
});

afterEach(() => {
  useCanopyStore.setState({
    isOpen: false,
    snapshot: null,
    mode: "unset",
    order: null,
    unreadOnly: false,
    trashExpanded: false,
  });
  useTerminalInputStore.setState({ draftInputs: new Map() });
  useCanopyTrashReviewStore.setState({ request: null });
  window.localStorage.removeItem("daintree-canopy-order");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("CanopyView bulk trash of search results", () => {
  it("offers the review only while a search has results", async () => {
    await open([run("a"), run("b", { title: "Ship docs" })]);
    expect(trashResultsButton()).toBeNull();
    await search("review");
    expect(trashResultsButton()).not.toBeNull();
    await search("nothing matches this");
    expect(trashResultsButton()).toBeNull();
  });

  it("lists exactly the search's results, with project and observed state", async () => {
    await open([
      run("a"),
      run("b", { workspaceId: "p2", agentState: "working", waitingReason: undefined }),
      run("c", { title: "Ship docs" }),
    ]);
    await search("review");
    await openReview();
    const rows = reviewRows();
    expect(rows.map((row) => row.getAttribute("data-run-id")).sort()).toEqual(["a", "b"]);
    const a = rows.find((row) => row.getAttribute("data-run-id") === "a")!;
    const b = rows.find((row) => row.getAttribute("data-run-id") === "b")!;
    expect(b.textContent).toContain("Review b");
    expect(b.textContent).toContain("api");
    expect(a.textContent).toContain("app");
    // Each in the words the inbox uses for what Daintree observed of it.
    const working = bandLabel("running", { agentState: "working" });
    expect(b.textContent).toContain(working);
    expect(a.textContent).not.toContain(working);
    expect(document.body.textContent).toContain("Trash results for 'review'?");
  });

  it("starts working runs, typed input and drafted replies unticked, but not a CLI suggestion", async () => {
    const canopy = await open([
      run("idle"),
      run("busy", { agentState: "working", waitingReason: undefined }),
      run("typed"),
      run("ghost"),
      run("drafted"),
    ]);
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        state:
          target.runId === "typed" ? "typed" : target.runId === "ghost" ? "suggestion" : "empty",
      }))
    );
    useTerminalInputStore.setState({
      draftInputs: new Map([[`${isolatedComposerScope()}:drafted`, "half a reply"]]),
    });
    await search("review");
    await openReview();
    const byId = new Map(reviewRows().map((row) => [row.getAttribute("data-run-id"), row]));
    expect(ticked(byId.get("idle")!)).toBe(true);
    expect(ticked(byId.get("ghost")!)).toBe(true);
    expect(ticked(byId.get("busy")!)).toBe(false);
    expect(byId.get("busy")!.getAttribute("data-hold")).toBe("working");
    expect(ticked(byId.get("typed")!)).toBe(false);
    expect(byId.get("typed")!.getAttribute("data-hold")).toBe("typed");
    expect(ticked(byId.get("drafted")!)).toBe(false);
    expect(byId.get("drafted")!.getAttribute("data-hold")).toBe("reply");
    // Only the ticked ones go, in one call, each in the incarnation listed.
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    expect(canopy.trashBatch).toHaveBeenCalledTimes(1);
    const sent = canopy.trashBatch.mock.calls[0]![0];
    expect(sent.map((target) => target.runId).sort()).toEqual(["ghost", "idle"]);
    expect(sent.every((target) => target.spawnedAt === SPAWNED)).toBe(true);
    expect(canopy.trash).not.toHaveBeenCalled();
  });

  it("lets a held run be ticked by hand before trashing", async () => {
    const canopy = await open([run("idle"), run("busy", { agentState: "working" })]);
    await search("review");
    await openReview();
    const busy = reviewRows().find((row) => row.getAttribute("data-run-id") === "busy")!;
    await act(async () => {
      fireEvent.click(busy.querySelector("[role=checkbox]")!);
    });
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    expect(canopy.trashBatch.mock.calls[0]![0].map((target) => target.runId).sort()).toEqual([
      "busy",
      "idle",
    ]);
  });

  it("closes once every run went, and one Z, wherever the keyboard lands, takes them all back", async () => {
    const canopy = await open([run("a"), run("b"), run("other", { title: "Ship docs" })]);
    await search("review");
    await openReview();
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    // Past the dialog's close, where it hands the keyboard back.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, DIALOG_CLOSED_MS));
    });
    expect(reviewRows()).toHaveLength(0);
    expect(document.body.textContent).toContain("Trashed 2 agents");
    expect(document.activeElement).not.toBe(searchInput());
    // The trashed runs leave the fleet, and every result with them.
    await act(async () => {
      useFleetSnapshotStore.setState({
        snapshot: {
          runs: [run("other", { title: "Ship docs" })],
          changedAt: NOW + 1,
          degraded: false,
          lastSuccessfulAt: NOW + 1,
        },
      });
    });
    await frames();
    const active = document.activeElement;
    expect(active).not.toBe(searchInput());
    expect(active).not.toBe(document.body);
    await act(async () => {
      fireEvent.keyDown(active!, { key: "z" });
    });
    expect(canopy.untrashBatch).toHaveBeenCalledTimes(1);
    expect([...canopy.untrashBatch.mock.calls[0]![0]].sort()).toEqual([1, 2]);
    expect(canopy.untrash).not.toHaveBeenCalled();
  });

  it("keeps the review open on a refusal, naming why each run stayed", async () => {
    const canopy = await open([run("a"), run("b")]);
    canopy.trashBatch.mockImplementation(async (targets) =>
      targets.map((target) =>
        target.runId === "a"
          ? { runId: "a", receipt: 7 }
          : { runId: target.runId, error: "This project is being driven from another screen." }
      )
    );
    await search("review");
    await openReview();
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    await frames();
    const byId = new Map(reviewRows().map((row) => [row.getAttribute("data-run-id"), row]));
    expect(byId.get("a")!.getAttribute("data-outcome")).toBe("trashed");
    expect(byId.get("b")!.getAttribute("data-outcome")).toBe("failed");
    expect(byId.get("b")!.textContent).toContain(
      "Not trashed: This project is being driven from another screen."
    );
    expect(document.body.textContent).toContain("Trashed 1 of 2 agents");
  });

  it("says a host's whole refusal for each of its runs", async () => {
    const canopy = await open([run("a"), run("b")]);
    canopy.trashBatch.mockRejectedValue(new Error("Host went away."));
    await search("review");
    await openReview();
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    await frames();
    expect(reviewRows().map((row) => row.getAttribute("data-outcome"))).toEqual([
      "failed",
      "failed",
    ]);
    expect(document.body.textContent).toContain("Not trashed: Host went away.");
  });

  it("opens the review with Cmd+A from a row, but leaves Cmd+A in the search to its words", async () => {
    await open([run("a"), run("b")]);
    await search("review");
    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: "a", metaKey: true });
    });
    await frames();
    expect(reviewRows()).toHaveLength(0);
    const row = document.getElementById("canopy-card-a")!;
    await act(async () => {
      fireEvent.keyDown(row, { key: "a", metaKey: true });
    });
    await frames();
    expect(reviewRows()).toHaveLength(2);
  });

  it("does nothing on Cmd+A from a row with no search", async () => {
    await open([run("a"), run("b")]);
    const row = document.getElementById("canopy-card-a")!;
    await act(async () => {
      fireEvent.keyDown(row, { key: "a", metaKey: true });
    });
    await frames();
    expect(reviewRows()).toHaveLength(0);
  });

  it("leaves a run whose input couldn't be read ticked, and says so", async () => {
    const canopy = await open([run("a")]);
    canopy.readInputLines.mockRejectedValue(new Error("unreachable"));
    await search("review");
    await openReview();
    const [row] = reviewRows();
    expect(ticked(row!)).toBe(true);
    expect(row!.textContent).toContain("Its input couldn't be checked");
  });

  it("starts runs whose worktree holds work only on this machine unticked, saying what git counted", async () => {
    const canopy = await open([
      run("clean", { worktreeId: "/wt/clean" }),
      run("unpushed", { worktreeId: "/wt/unpushed" }),
      run("dirty", { worktreeId: "/wt/dirty" }),
      run("typed", { worktreeId: "/wt/typed" }),
      run("unread", { worktreeId: "/wt/unread" }),
    ]);
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        state: target.runId === "typed" ? "typed" : "empty",
      }))
    );
    canopy.readWorktrees.mockImplementation(async (targets) =>
      targets.flatMap((target): CanopyWorktreeReading[] => {
        const observed = (unpushedCommits: number, changedEntries: number) => ({
          runId: target.runId,
          work: { kind: "observed" as const, unpushedCommits, changedEntries, hiddenFromStatus: 0 },
        });
        switch (target.runId) {
          case "clean":
            return [observed(0, 0)];
          case "unpushed":
            return [observed(72, 0)];
          case "dirty":
            return [observed(0, 3)];
          case "typed":
            return [observed(1, 1)];
          default:
            return [];
        }
      })
    );
    await search("review");
    await openReview();
    const byId = new Map(reviewRows().map((row) => [row.getAttribute("data-run-id"), row]));
    expect(ticked(byId.get("clean")!)).toBe(true);
    expect(byId.get("clean")!.getAttribute("data-hold")).toBeNull();
    expect(ticked(byId.get("unpushed")!)).toBe(false);
    expect(byId.get("unpushed")!.getAttribute("data-hold")).toBe("unpushed");
    expect(byId.get("unpushed")!.textContent).toContain("72 commits on no remote");
    expect(ticked(byId.get("dirty")!)).toBe(false);
    expect(byId.get("dirty")!.getAttribute("data-hold")).toBe("uncommitted");
    expect(byId.get("dirty")!.textContent).toContain("3 changed or untracked paths");
    // A typed draft is weighed first, but never hides what git counted.
    expect(byId.get("typed")!.getAttribute("data-hold")).toBe("typed");
    expect(byId.get("typed")!.textContent).toContain(
      "Text typed in its terminal · 1 commit on no remote · 1 changed or untracked path"
    );
    // No answer for a run in a worktree is never a pass.
    expect(ticked(byId.get("unread")!)).toBe(false);
    expect(byId.get("unread")!.getAttribute("data-hold")).toBe("unreadable");
    expect(byId.get("unread")!.textContent).toContain("Worktree state unreadable");
    await act(async () => {
      fireEvent.click(dialogButton("Trash 1 agent"));
    });
    expect(canopy.trashBatch.mock.calls[0]![0].map((target) => target.runId)).toEqual(["clean"]);
  });

  it.each([
    [
      "rejects",
      (canopy: ReturnType<typeof installElectron>) =>
        canopy.readWorktrees.mockRejectedValue(new Error("unknown channel")),
    ],
    [
      "throws",
      (canopy: ReturnType<typeof installElectron>) =>
        canopy.readWorktrees.mockImplementation(() => {
          throw new Error("no preload");
        }),
    ],
  ])(
    "starts a run in a worktree unticked when the read %s, but not one in none",
    async (_how, fail) => {
      const canopy = await open([run("inTree", { worktreeId: "/wt/a" }), run("loose")]);
      fail(canopy);
      await search("review");
      await openReview();
      const byId = new Map(reviewRows().map((row) => [row.getAttribute("data-run-id"), row]));
      expect(ticked(byId.get("inTree")!)).toBe(false);
      expect(byId.get("inTree")!.getAttribute("data-hold")).toBe("unreadable");
      expect(ticked(byId.get("loose")!)).toBe(true);
      // The input lines still answered, so nothing is said of them.
      expect(byId.get("loose")!.textContent).not.toContain("couldn't be checked");
    }
  );

  it("still says an input couldn't be checked beside what git counted", async () => {
    const canopy = await open([run("a", { worktreeId: "/wt/a" })]);
    canopy.readInputLines.mockRejectedValue(new Error("unreachable"));
    canopy.readWorktrees.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        work: { kind: "observed", unpushedCommits: 2, changedEntries: 0, hiddenFromStatus: 0 },
      }))
    );
    await search("review");
    await openReview();
    const [row] = reviewRows();
    expect(ticked(row!)).toBe(false);
    expect(row!.textContent).toContain("Its input couldn't be checked · 2 commits on no remote");
  });

  it("decides nothing from an earlier opening's late answer", async () => {
    let release: (readings: CanopyWorktreeReading[]) => void = () => {};
    const canopy = await open([run("a", { worktreeId: "/wt/a" })]);
    canopy.readWorktrees.mockImplementationOnce(
      () =>
        new Promise<CanopyWorktreeReading[]>((resolve) => {
          release = resolve;
        })
    );
    await search("review");
    await act(async () => {
      fireEvent.click(trashResultsButton()!);
    });
    // Closed while its read is out, then opened again.
    await act(async () => {
      fireEvent.click(dialogButton("Cancel"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, DIALOG_CLOSED_MS));
    });
    canopy.readWorktrees.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        work: { kind: "observed", unpushedCommits: 5, changedEntries: 0, hiddenFromStatus: 0 },
      }))
    );
    await openReview();
    await act(async () => {
      release([
        {
          runId: "a",
          work: { kind: "observed", unpushedCommits: 0, changedEntries: 0, hiddenFromStatus: 0 },
        },
      ]);
    });
    await frames();
    const [row] = reviewRows();
    expect(ticked(row!)).toBe(false);
    expect(row!.textContent).toContain("5 commits on no remote");
  });
});

describe("CanopyView Trash review handed over by the global Assistant (#18494)", () => {
  const finished = (runId: string, overrides: Partial<Run> = {}) =>
    run(runId, {
      agentId: "pi",
      waitingReason: undefined,
      handBack: { stoppedAt: NOW - 60_000 },
      ...overrides,
    });

  /** Hands the named runs over as main would, and lets the review read them. */
  async function hand(runs: { workspaceId?: string; runId: string; spawnedAt?: number }[], id = 1) {
    await act(async () => {
      useCanopyTrashReviewStore.getState().offer({
        id,
        runs: runs.map((named) => ({
          workspaceId: named.workspaceId ?? "p1",
          runId: named.runId,
          spawnedAt: named.spawnedAt ?? SPAWNED,
        })),
      });
    });
    await frames();
  }

  function row(runId: string): HTMLElement {
    return reviewRows().find((candidate) => candidate.getAttribute("data-run-id") === runId)!;
  }

  function disabled(element: HTMLElement): boolean {
    return element.querySelector("[role=checkbox]")?.hasAttribute("disabled") === true;
  }

  async function tick(...runIds: string[]) {
    for (const runId of runIds) {
      await act(async () => {
        fireEvent.click(row(runId).querySelector("[role=checkbox]")!);
      });
    }
  }

  async function publish(runs: Run[], at: number) {
    await act(async () => {
      useFleetSnapshotStore.setState({
        snapshot: { runs, changedAt: at, degraded: false, lastSuccessfulAt: at },
      });
    });
    await frames();
  }

  const mixedFleet = () => [
    finished("done-1"),
    finished("done-2"),
    finished("draft"),
    finished("resumed"),
    finished("unrelated"),
  ];

  it("lists only the runs it named, in the incarnation it named, with nothing ticked", async () => {
    const frame = canopyTestFrame();
    const canopy = await open(mixedFleet(), frame);
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        // Pi's editor before its reader shipped: nothing could be told.
        state: target.runId === "draft" ? "typed" : "unknown",
        mark: { typedAt: NOW - 120_000 },
      }))
    );
    await hand([
      { runId: "done-1" },
      // The same id named again in an older incarnation leaves the live one listed.
      { runId: "done-1", spawnedAt: SPAWNED - 7 },
      { runId: "done-2" },
      { runId: "draft" },
      { runId: "resumed" },
      // A respawned terminal under the same id, and an id nothing here lists.
      { runId: "unrelated", spawnedAt: SPAWNED - 1 },
      { runId: "nowhere" },
    ]);
    expect(reviewRows().map((candidate) => candidate.getAttribute("data-run-id"))).toEqual(
      expect.arrayContaining(["done-1", "done-2", "draft", "resumed"])
    );
    expect(reviewRows()).toHaveLength(4);
    expect(reviewRows().some(ticked)).toBe(false);
    expect(document.body.textContent).toContain("Trash agents the Assistant picked?");
    expect(document.body.textContent).toContain("3 more agents it picked aren't listed here");
    // The draft is out of reach; input nobody could read is the person's to weigh.
    expect(row("draft").getAttribute("data-hold")).toBe("typed");
    expect(disabled(row("draft"))).toBe(true);
    expect(disabled(row("done-1"))).toBe(false);
    expect(row("done-1").textContent).toContain("Its input couldn't be checked");
    // Nothing goes until the person ticks it.
    expect(dialogButton("Trash 0 agents").getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      fireEvent.click(row("done-1").querySelector("[data-bulk-trash-go-to]")!);
    });
    expect(frame.goToRun).toHaveBeenCalledWith({
      place: { hostId: null, runId: "done-1", workspaceId: "p1" },
      newWindow: false,
    });
    // Held until the person closes its review, so a reset reopens it.
    expect(useCanopyTrashReviewStore.getState().request?.id).toBe(1);
    await act(async () => {
      fireEvent.click(dialogButton("Cancel"));
    });
    await frames();
    expect(useCanopyTrashReviewStore.getState().request).toBeNull();
    expect(reviewRows()).toHaveLength(0);
  });

  it("leaves out a worker that resumes while it is open, and trashes only what is still finished", async () => {
    const canopy = await open(mixedFleet());
    // A control pane with a draft in it, as its screen shows.
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        state: target.runId === "draft" ? ("typed" as const) : ("empty" as const),
        mark: target.runId === "draft" ? { typedAt: NOW - 30_000 } : {},
      }))
    );
    await hand([
      { runId: "done-1" },
      { runId: "done-2" },
      { runId: "draft" },
      { runId: "resumed" },
    ]);
    await tick("done-1", "done-2", "draft", "resumed");
    expect(disabled(row("draft"))).toBe(true);
    expect(dialogButton("Trash 3 agents")).toBeTruthy();
    const fleet = mixedFleet().map((candidate) =>
      candidate.runId === "resumed"
        ? { ...candidate, agentState: "working" as const, since: NOW - 1_000 }
        : candidate
    );
    await publish(fleet, NOW + 1);
    expect(row("resumed").getAttribute("data-drop")).toBe("working");
    expect(ticked(row("resumed"))).toBe(false);
    expect(disabled(row("resumed"))).toBe(true);
    expect(row("resumed").textContent).toContain("Left out: it started working");
    // Settled again, it stays out: it worked since the review read it.
    await publish(
      fleet.map((candidate) =>
        candidate.runId === "resumed"
          ? { ...candidate, agentState: "waiting" as const, since: NOW - 500 }
          : candidate
      ),
      NOW + 2
    );
    // Out for good, for the reason it first left.
    expect(row("resumed").getAttribute("data-drop")).toBe("working");
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    await frames();
    expect(canopy.trashBatch).toHaveBeenCalledTimes(1);
    expect(canopy.trashBatch.mock.calls[0]![0].map((target) => target.runId).sort()).toEqual([
      "done-1",
      "done-2",
    ]);
    // Each goes held to the input it was trashed on, for main to check again.
    expect(
      canopy.trashBatch.mock.calls[0]![0].every((target) => target.unchanged !== undefined)
    ).toBe(true);
  });

  it.each([
    ["an approval", { waitingReason: "approval" as const }, "asking"],
    ["a respawn", { spawnedAt: SPAWNED + 5 }, "respawned"],
  ])("leaves out a ticked run on %s", async (_name, change, drop) => {
    const canopy = await open(mixedFleet());
    await hand([{ runId: "done-1" }, { runId: "done-2" }]);
    await tick("done-1", "done-2");
    await publish(
      mixedFleet().map((candidate) =>
        candidate.runId === "done-2" ? { ...candidate, ...change } : candidate
      ),
      NOW + 1
    );
    expect(row("done-2").getAttribute("data-drop")).toBe(drop);
    await act(async () => {
      fireEvent.click(dialogButton("Trash 1 agent"));
    });
    await frames();
    expect(canopy.trashBatch.mock.calls[0]![0].map((target) => target.runId)).toEqual(["done-1"]);
  });

  it("checks the input again at Trash, so a paste its screen can't show keeps the run", async () => {
    const canopy = await open(mixedFleet());
    let pasted = false;
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        state: "unknown" as const,
        mark: { typedAt: pasted && target.runId === "done-2" ? Date.now() : NOW - 120_000 },
      }))
    );
    await hand([{ runId: "done-1" }, { runId: "done-2" }]);
    await tick("done-1", "done-2");
    pasted = true;
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    await frames();
    expect(canopy.readInputLines).toHaveBeenCalledTimes(2);
    expect(canopy.trashBatch.mock.calls[0]![0]).toEqual([
      { runId: "done-1", spawnedAt: SPAWNED, unchanged: { typedAt: NOW - 120_000 } },
    ]);
  });

  it("sends nothing when the input can't be read again at Trash", async () => {
    const canopy = await open(mixedFleet());
    await hand([{ runId: "done-1" }]);
    await tick("done-1");
    canopy.readInputLines.mockRejectedValueOnce(new Error("Too many requests"));
    await act(async () => {
      fireEvent.click(dialogButton("Trash 1 agent"));
    });
    await frames();
    expect(canopy.trashBatch).not.toHaveBeenCalled();
    expect(row("done-1").getAttribute("data-drop")).toBe("recheck");
  });

  it("keeps a dropped run out after what dropped it clears, and one at its own approval from the start", async () => {
    const canopy = await open([
      ...mixedFleet(),
      finished("approving", { waitingReason: "approval", agentState: "waiting" }),
    ]);
    await hand([{ runId: "done-1" }, { runId: "done-2" }, { runId: "approving" }]);
    expect(disabled(row("approving"))).toBe(true);
    await tick("done-1", "done-2");
    const asked = mixedFleet().map((candidate) =>
      candidate.runId === "done-2" ? { ...candidate, questionAttention: 1 } : candidate
    );
    await publish(asked, NOW + 1);
    expect(row("done-2").getAttribute("data-drop")).toBe("asking");
    // Answered from another window: the count is back where it was.
    await publish(mixedFleet(), NOW + 2);
    expect(row("done-2").getAttribute("data-drop")).toBe("asking");
    expect(ticked(row("done-2"))).toBe(false);
    await act(async () => {
      fireEvent.click(dialogButton("Trash 1 agent"));
    });
    await frames();
    expect(canopy.trashBatch.mock.calls[0]![0].map((target) => target.runId)).toEqual(["done-1"]);
  });

  it("keeps out a run dropped while the Trash-time read waits, though what dropped it cleared", async () => {
    const canopy = await open(mixedFleet());
    await hand([{ runId: "done-1" }, { runId: "done-2" }]);
    await tick("done-1", "done-2");
    let answer: (readings: CanopyInputLineReading[]) => void = () => {};
    canopy.readInputLines.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    await act(async () => {
      fireEvent.click(dialogButton("Trash 2 agents"));
    });
    await publish(
      mixedFleet().map((candidate) =>
        candidate.runId === "done-2" ? { ...candidate, questionAttention: 1 } : candidate
      ),
      NOW + 1
    );
    await publish(mixedFleet(), NOW + 2);
    await act(async () => {
      answer(["done-1", "done-2"].map((runId) => ({ runId, state: "empty" as const, mark: {} })));
    });
    await frames();
    expect(canopy.trashBatch.mock.calls[0]![0].map((target) => target.runId)).toEqual(["done-1"]);
  });

  it("reopens a review reset under it as of when the person first saw it, a paste since left out", async () => {
    const canopy = await open(mixedFleet());
    const paste: { at?: number } = {};
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({
        runId: target.runId,
        state: "unknown" as const,
        mark: target.runId === "done-2" && paste.at !== undefined ? { typedAt: paste.at } : {},
      }))
    );
    await hand([{ runId: "done-1" }, { runId: "done-2" }]);
    const firstSeen = useCanopyTrashReviewStore.getState().request?.openedAt;
    expect(firstSeen).toBeDefined();
    expect(row("done-2").getAttribute("data-drop")).toBeNull();
    paste.at = Date.now() + 1;
    await act(async () => {
      useCanopyStore.setState({ isOpen: false });
    });
    await act(async () => {
      useCanopyStore.setState({ isOpen: true });
    });
    await frames();
    expect(useCanopyTrashReviewStore.getState().request?.openedAt).toBe(firstSeen);
    expect(row("done-2").getAttribute("data-drop")).toBe("typed");
    expect(disabled(row("done-2"))).toBe(true);
    expect(disabled(row("done-1"))).toBe(false);
  });

  it("keeps a run left out over a Decisions ask out when the review opens again, and not in the next hand-over", async () => {
    await open(mixedFleet());
    await hand([{ runId: "done-1" }, { runId: "done-2" }]);
    await publish(
      mixedFleet().map((candidate) =>
        candidate.runId === "done-2" ? { ...candidate, questionAttention: 1 } : candidate
      ),
      NOW + 1
    );
    // Answered elsewhere: nothing in its terminal or its state says it was ever asked.
    await publish(mixedFleet(), NOW + 2);
    await act(async () => {
      useCanopyStore.setState({ isOpen: false });
    });
    await act(async () => {
      useCanopyStore.setState({ isOpen: true });
    });
    await frames();
    expect(row("done-2").getAttribute("data-drop")).toBe("asking");
    expect(disabled(row("done-2"))).toBe(true);
    // Closed by the person: the next hand-over starts from nothing held.
    await act(async () => {
      fireEvent.click(dialogButton("Cancel"));
    });
    await frames();
    await hand([{ runId: "done-2" }], 2);
    expect(row("done-2").getAttribute("data-drop")).toBeNull();
    expect(disabled(row("done-2"))).toBe(false);
  });

  it("keeps a review's drops off a newer hand-over queued behind it", async () => {
    await open(mixedFleet());
    await hand([{ runId: "done-1" }, { runId: "done-2" }]);
    await hand([{ runId: "done-2" }], 2);
    await publish(
      mixedFleet().map((candidate) =>
        candidate.runId === "done-2" ? { ...candidate, questionAttention: 1 } : candidate
      ),
      NOW + 1
    );
    expect(row("done-2").getAttribute("data-drop")).toBe("asking");
    await publish(mixedFleet(), NOW + 2);
    await act(async () => {
      fireEvent.click(dialogButton("Cancel"));
    });
    await frames();
    expect(useCanopyTrashReviewStore.getState().request?.id).toBe(2);
    expect(reviewRows()).toHaveLength(1);
    expect(row("done-2").getAttribute("data-drop")).toBeNull();
  });

  it("goes back to the review, sending nothing, when every ticked run took input", async () => {
    const canopy = await open(mixedFleet());
    let typed = false;
    canopy.readInputLines.mockImplementation(async (targets) =>
      targets.map((target) => ({ runId: target.runId, state: typed ? "typed" : "empty", mark: {} }))
    );
    await hand([{ runId: "done-1" }]);
    await tick("done-1");
    typed = true;
    await act(async () => {
      fireEvent.click(dialogButton("Trash 1 agent"));
    });
    await frames();
    expect(canopy.trashBatch).not.toHaveBeenCalled();
    expect(row("done-1").getAttribute("data-drop")).toBe("typed");
    expect(dialogButton("Trash 0 agents").getAttribute("aria-disabled")).toBe("true");
  });
});
