// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createEvent, fireEvent, render as rtlRender, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";

/** The app root provides tooltips; the rows' action buttons need one. */
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });
import type { FleetRunRow, FleetSnapshot } from "@shared/types/ipc/fleet";
import {
  CANOPY_SEARCH_MAX_ALTERNATIVES,
  CANOPY_SEARCH_MAX_TERMS,
  type CanopyCard,
  type CanopySnapshot,
} from "@shared/types/ipc/canopy";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = ResizeObserverStub as typeof ResizeObserver;
  }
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

const dispatchMock = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch: dispatchMock } }));
interface ReplyRoute {
  submitText: (text: string, imagePaths: readonly string[]) => Promise<boolean>;
  sendEnter: () => void;
}
// What the pane hands its terminal and reply, for a test to open the stream and send.
const pane = vi.hoisted(() => ({
  stream: null as
    | ((state: { watchId: number; ended: boolean; secretPrompt: boolean }) => void)
    | null,
  reply: null as {
    submitText: (text: string, imagePaths: readonly string[]) => Promise<boolean>;
    modEnterSend?: () => ReplyRoute;
    ref?: React.Ref<{ focus: () => void }>;
  } | null,
  /** The reply draws an editor that takes the keyboard; off, it draws nothing. */
  editable: false,
  /** The reply's expanded editor: a dialog drawn into the page, outside the panel's DOM. */
  expanded: false,
}));
// The pane's live terminal needs a canvas and a PTY host; the list is what is tested here.
vi.mock("../CanopyTerminal", () => ({
  CanopyTerminal: ({
    runId,
    onStreamChange,
  }: {
    runId: string;
    onStreamChange: NonNullable<typeof pane.stream>;
  }) => {
    pane.stream = onStreamChange;
    return (
      <div data-canopy-terminal="" data-run={runId}>
        <textarea aria-label="Terminal input" />
      </div>
    );
  },
}));
vi.mock("@/components/Terminal/HybridInputBar", async () => {
  const { useImperativeHandle, useRef } = await import("react");
  const { createPortal } = await import("react-dom");
  return {
    HybridInputBar: (props: NonNullable<typeof pane.reply>) => {
      pane.reply = props;
      const editor = useRef<HTMLDivElement>(null);
      useImperativeHandle(props.ref, () => ({ focus: () => editor.current?.focus() }));
      if (!pane.editable) return null;
      return (
        <div className="cm-editor">
          <div ref={editor} tabIndex={-1} data-reply-editor="" />
          {pane.expanded && createPortal(<textarea aria-label="Expanded editor" />, document.body)}
        </div>
      );
    },
  };
});
vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));

import { notify } from "@/lib/notify";
import { keybindingService } from "@/services/KeybindingService";
import { CanopyView } from "../CanopyView";
import { CANOPY_SURFACE, type CanopyFrame } from "../canopyFrame";
import { CANOPY_TITLE } from "../canopyTerms";
import { useCanopyStore } from "@/store/canopyStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { UI_DOHERTY_THRESHOLD } from "@/lib/animationUtils";
import { useFleetSnapshotStore } from "@/store/fleetSnapshotStore";
import { useProjectStore } from "@/store/projectStore";
import { __resetCanopySeenForTests } from "@/lib/canopySeen";
import { __resetCanopyPlaceForTests } from "../CanopyPlace";
import { CANOPY_REVEAL_MS } from "../canopyOrder";
import { canopyTestFrame } from "./canopyTestFrame";

const NOW = Date.now();

/** What hosts the inbox in each test: the Canopy window's decisions, as spies. */
let frame: CanopyFrame;

function run(runId: string, overrides: Partial<FleetSnapshot["runs"][number]> = {}) {
  return {
    runId,
    workspaceId: "p1",
    spawnedAt: NOW - 3_600_000,
    cwd: "/repo",
    agentId: "claude" as const,
    ...overrides,
  };
}

const canopySnapshot: CanopySnapshot = {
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
};

let fleetApi = {
  parkRun: vi.fn(async (_runId: string, _input?: unknown) => {}),
  unparkRun: vi.fn(async (_runId: string) => {}),
  snoozeRun: vi.fn(async (_runId: string, _option: string) => {}),
  unsnoozeRun: vi.fn(async (_runId: string) => {}),
};

function installElectron(
  snapshot: CanopySnapshot = canopySnapshot,
  branchOf: (runId: string) => Promise<string | null> = async (runId) => `feature/${runId}`
) {
  const canopy = {
    onSnapshotUpdated: vi.fn(() => () => {}),
    setActive: vi.fn(async () => snapshot),
    refresh: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
    trash: vi.fn(async (): Promise<number | null> => null),
    untrash: vi.fn(async () => {}),
    reread: vi.fn(async () => {}),
    setShown: vi.fn(async () => {}),
    archive: vi.fn(
      async (
        runId: string,
        target: { spawnedAt: number },
        _expectTurn?: number
      ): Promise<unknown> => ({
        runId,
        spawnedAt: target.spawnedAt,
        turn: 0,
        readTurn: 0,
        markedUnreadAt: null,
        version: 1,
      })
    ),
    unarchive: vi.fn(async () => {}),
    markSeen: vi.fn(async (_runId: string, _looking?: boolean, _place?: string) => {}),
    // Each read change answers with the mark it left, as main does.
    setRead: vi.fn(
      async (runId: string, target: { spawnedAt: number }, read: boolean, turn?: number) => ({
        runId,
        spawnedAt: target.spawnedAt,
        turn: turn ?? 0,
        readTurn: read ? (turn ?? 0) : 0,
        markedUnreadAt: read ? null : NOW,
        version: 2,
      })
    ),
    markAllRead: vi.fn(async (targets: Array<{ runId: string; spawnedAt: number; turn: number }>) =>
      targets.map((target) => ({
        ...target,
        readTurn: target.turn,
        markedUnreadAt: null,
        version: 2,
      }))
    ),
    restoreReads: vi.fn(async (_restores: unknown[]) => {}),
    runBranch: vi.fn((runId: string, _target: { spawnedAt: number }) => branchOf(runId)),
    searchScreens: vi.fn(
      async (
        _targets: Array<{ runId: string; spawnedAt: number; terms: string[]; orTerms?: string[][] }>
      ) => [] as string[]
    ),
    // No assistants: a full, empty directory of this machine.
    readAgentDirectory: vi.fn(async () => ({
      coverage: "ok" as const,
      observedAt: 1,
      complete: true,
      omitted: 0,
      entries: [],
    })),
    rename: vi.fn(async (_runId: string, _target: { spawnedAt: number }, _title: string) => {}),
    setMode: vi.fn(async (mode: CanopySnapshot["mode"], _expectRevision?: number) => ({
      ...snapshot,
      mode,
      modeRevision: 5,
      activated: mode === "on",
    })),
  };
  fleetApi = {
    parkRun: vi.fn(async () => {}),
    unparkRun: vi.fn(async () => {}),
    snoozeRun: vi.fn(async () => {}),
    unsnoozeRun: vi.fn(async () => {}),
  };
  Object.defineProperty(window, "electron", {
    value: {
      canopy,
      fleet: fleetApi,
      terminal: { restore: vi.fn() },
      system: { openExternal: vi.fn() },
      window: { close: vi.fn(async () => {}) },
    },
    configurable: true,
    writable: true,
  });
  return canopy;
}

/** The callout offering reading above a listed inbox; null while it isn't shown. */
function readingCallout(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-canopy-reading-offer]");
}

/** Every control on the page that asks to turn reading on, by what it says. */
function readingAsks(): string[] {
  return [...document.querySelectorAll<HTMLElement>("button")]
    .map((button) => button.textContent?.trim() ?? "")
    .filter((words) => /^turn on/i.test(words));
}

function screenButton(root: HTMLElement, name: string): HTMLElement {
  const found = [...root.querySelectorAll<HTMLElement>("button")].find(
    (button) => button.textContent?.trim() === name
  );
  if (!found) throw new Error(`No button "${name}"`);
  return found;
}

/** The header's line beside the title. */
function summaryWords() {
  return document.querySelector("[data-testid=canopy-summary]")?.textContent ?? "";
}

/** What the empty Needs you band says, above the listbox; null while it has rows. */
function bandWords() {
  return (
    document.querySelector(
      "[role=group][aria-labelledby=canopy-needs-you-label] [data-canopy-empty-line]"
    )?.textContent ?? null
  );
}

/** Drain the landing effect's two animation frames. */
async function frames() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

beforeEach(() => {
  frame = canopyTestFrame();
  __resetCanopySeenForTests();
  __resetCanopyPlaceForTests();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  useProjectStore.setState({
    projects: [{ id: "p1", path: "/repo", name: "app", emoji: "🌳", lastOpened: NOW }],
  });
  useFleetSnapshotStore.setState({
    snapshot: {
      runs: [
        run("waiting", { agentState: "waiting", waitingReason: "approval", since: NOW - 60_000 }),
        run("asking", { agentState: "waiting", waitingReason: "question", since: NOW - 40_000 }),
        run("working", { agentState: "working", since: NOW - 30_000 }),
      ],
      changedAt: NOW,
      degraded: false,
      lastSuccessfulAt: NOW,
    },
  });
  useCanopyStore.setState({ isOpen: true, snapshot: canopySnapshot, mode: "on" });
});

afterEach(() => {
  useCanopyStore.setState({
    isOpen: false,
    snapshot: null,
    mode: "unset",
    order: null,
    unreadOnly: false,
    readingOfferDismissed: false,
    listWidth: null,
    listDrag: null,
    outdatedHost: false,
  });
  window.localStorage.removeItem("daintree-canopy-order");
  window.localStorage.removeItem("daintree-canopy-reading-offer-dismissed");
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

/** A reading that puts a working agent above everything: stuck on the same step. */
function stuckCard(runId: string): CanopyCard {
  return {
    runId,
    spawnedAt: NOW - 3_600_000,
    revision: 2,
    category: "working",
    confidence: 0.9,
    attentionProbability: 0.9,
    attentionScore: 95,
    priority: 95,
    stage: "described",
    wordsFromEarlierRead: false,
    priorityFromEarlierRead: false,
    wordsCategory: "working",
    describing: false,
    task: null,
    headline: "Retrying the same failing install",
    summary: null,
    question: null,
    options: [],
    secretPrompt: false,
    risk: "unknown",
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
    observedAt: NOW + 10_000,
  };
}

/** A question read as a quiet one: worth answering, not paging for. */
function quietQuestion(runId: string): CanopyCard {
  return {
    ...stuckCard(runId),
    category: "question",
    wordsCategory: "question",
    attentionScore: 70,
    priority: 70,
    headline: "Asks which port to use",
    question: "Which port should the server use?",
  };
}

/** A run with turns the user hasn't read. */
function unreadMark(runId: string, turn: number) {
  return { runId, spawnedAt: NOW - 3_600_000, turn, readTurn: 0, markedUnreadAt: null, version: 1 };
}

function liveRun(container: HTMLElement) {
  return container.ownerDocument.querySelector("[data-canopy-terminal]")?.getAttribute("data-run");
}

function cards(container: HTMLElement) {
  return [...container.ownerDocument.querySelectorAll<HTMLElement>("[data-canopy-card]")];
}

function searchInput() {
  return document.querySelector<HTMLInputElement>(`${CANOPY_SURFACE} input[role=combobox]`)!;
}

function searchNotes() {
  return [...document.querySelectorAll<HTMLElement>("[data-testid=canopy-search-notes] p")].map(
    (note) => note.textContent
  );
}

function selectedRun(container: HTMLElement) {
  return cards(container)
    .find((card) => card.getAttribute("aria-selected") === "true")
    ?.id.replace(/^canopy-card-/, "");
}

/** Past the panel's wait on the typing before it reads terminals for a search. */
const SCREEN_SEARCH_SETTLE_MS = 250;

async function screenSearchSettled() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, SCREEN_SEARCH_SETTLE_MS));
  });
}

async function search(value: string) {
  await act(async () => {
    fireEvent.change(searchInput(), { target: { value } });
  });
}

function terminalInput(container: HTMLElement) {
  return container.ownerDocument.querySelector<HTMLTextAreaElement>(
    "[data-canopy-terminal] textarea"
  )!;
}

describe("CanopyView search", () => {
  it("keeps every plain key typed into the search from acting on an agent", async () => {
    const snapshot = {
      ...canopySnapshot,
      cards: [
        {
          ...stuckCard("waiting"),
          category: "approval" as const,
          wordsCategory: "approval" as const,
          question: "Do you want to proceed?",
          options: ["Yes", "No"],
          risk: "none" as const,
        },
      ],
      reads: [unreadMark("waiting", 2)],
    };
    useCanopyStore.setState({ snapshot });
    const canopy = installElectron(snapshot);
    const answer = vi.fn(async () => {});
    Object.assign(canopy, { answer });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const input = searchInput();
    expect(selectedRun(container)).toBe("waiting");
    for (const key of ["1", "2", "y", "Y", "r", "e", "u", "z", "j", "k"]) {
      fireEvent.keyDown(input, { key });
    }
    expect(canopy.archive).not.toHaveBeenCalled();
    expect(canopy.setRead).not.toHaveBeenCalled();
    expect(canopy.trash).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);

    // The same key on the row answers: the search alone held it back.
    fireEvent.keyDown(input, { key: "Tab" });
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "y" });
    });
    expect(answer).toHaveBeenCalled();
  });

  it("narrows the list to the runs a query names, selecting the top match", async () => {
    const snapshot = { ...canopySnapshot, cards: [stuckCard("working")] };
    useCanopyStore.setState({ snapshot });
    installElectron(snapshot);
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    expect(cards(container)).toHaveLength(3);

    await search("FAILING install");
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-working"]);
    expect(selectedRun(container)).toBe("working");
    expect(liveRun(container)).toBe("working");

    await search("failing nowhere");
    expect(cards(container)).toHaveLength(0);
    expect(document.body.textContent).toContain("No agent matches");

    // Escape clears the search, and closes nothing.
    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: "Escape" });
    });
    expect(searchInput().value).toBe("");
    expect(useCanopyStore.getState().isOpen).toBe(true);
    expect(window.electron.window.close).not.toHaveBeenCalled();
    expect(cards(container)).toHaveLength(3);
  });

  it("asks main only for the words a run doesn't hold, and lists what its terminal does", async () => {
    const canopy = installElectron();
    canopy.searchScreens.mockImplementation(async (targets) =>
      targets.filter((target) => target.runId === "asking").map((target) => target.runId)
    );
    const { container } = render(<CanopyView frame={frame} />);
    await frames();

    await search("app segfault");
    // Not on every keystroke: the terminals are read once the typing rests.
    expect(canopy.searchScreens).not.toHaveBeenCalled();
    expect(cards(container)).toHaveLength(0);
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(1);
    const targets = canopy.searchScreens.mock.calls[0]![0];
    // "app" is every run's project: only the word nothing on them holds is asked.
    expect(targets.map((target) => target.terms)).toEqual([
      ["segfault"],
      ["segfault"],
      ["segfault"],
    ]);
    // One alternative is the very ask a host from before alternatives takes.
    expect(targets.some((target) => Object.hasOwn(target, "orTerms"))).toBe(false);
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-asking"]);
    expect(selectedRun(container)).toBe("asking");
  });

  it("says a terminal search that failed, keeps what the words name, and asks it again on Retry (#17594)", async () => {
    const snapshot = {
      ...canopySnapshot,
      cards: [{ ...stuckCard("waiting"), headline: "Review of dfat-xth8" }],
    };
    useCanopyStore.setState({ snapshot });
    const canopy = installElectron(snapshot);
    canopy.searchScreens.mockRejectedValueOnce(new Error("Too many requests"));
    let refuseRetry: (error: Error) => void = () => {};
    canopy.searchScreens.mockImplementationOnce(
      () =>
        new Promise<string[]>((_resolve, reject) => {
          refuseRetry = reject;
        })
    );
    canopy.searchScreens.mockImplementation(async (targets) =>
      targets.filter((target) => target.runId === "asking").map((target) => target.runId)
    );
    const said: string[] = [];
    const unsubscribe = useAnnouncerStore.subscribe((state, before) => {
      if (state.polite && state.polite !== before.polite) said.push(state.polite.msg);
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();

    await search("dfat-xth8");
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(1);
    const asked = canopy.searchScreens.mock.calls[0]![0];
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-waiting"]);
    const gap = () =>
      document.querySelector<HTMLElement>("[data-testid=canopy-search-incomplete]") ?? null;
    expect(gap()?.textContent).toBe("Couldn't search terminalsRetry");
    expect(searchInput().getAttribute("aria-describedby")).toBe("canopy-search-gap");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, UI_DOHERTY_THRESHOLD + 50));
    });
    expect(said).toContain("1 match so far. Couldn't search terminals");
    // Tab from the search reaches the Retry, past the field's own Clear and the selected row.
    expect(selectedRun(container)).toBe("waiting");
    searchInput().focus();
    fireEvent.keyDown(searchInput(), { key: "Tab" });
    const retry = [...gap()!.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    expect(document.activeElement).toBe(retry);

    // A Retry on its way keeps the keyboard where it is; one that fails again is said again.
    await act(async () => {
      fireEvent.click(retry);
    });
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(2);
    expect(canopy.searchScreens.mock.calls[1]![0]).toEqual(asked);
    expect(document.activeElement).toBe(retry);
    await act(async () => {
      refuseRetry(new Error("Too many requests"));
    });
    expect(gap()).not.toBeNull();
    expect(document.activeElement).toBe(retry);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, UI_DOHERTY_THRESHOLD + 50));
    });
    expect(
      said.filter((words) => words === "1 match so far. Couldn't search terminals")
    ).toHaveLength(2);

    await act(async () => {
      fireEvent.click(retry);
    });
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(3);
    expect(canopy.searchScreens.mock.calls[2]![0]).toEqual(asked);
    expect(searchInput().value).toBe("dfat-xth8");
    expect(document.activeElement).toBe(searchInput());
    expect(gap()).toBeNull();
    expect(
      cards(container)
        .map((card) => card.id)
        .sort()
    ).toEqual(["canopy-card-asking", "canopy-card-waiting"]);
    expect(searchInput().getAttribute("aria-describedby")).toBeNull();
    // With every terminal searched, Tab goes on to the selected row again.
    fireEvent.keyDown(searchInput(), { key: "Tab" });
    expect(document.activeElement?.id).toBe("canopy-card-waiting");
    unsubscribe();
  });

  it("keeps a terminal's matches when a later read of the same search fails, and says so", async () => {
    const canopy = installElectron();
    canopy.searchScreens.mockImplementationOnce(async () => ["asking"]);
    // Refused before any promise is made: still a host that couldn't search.
    canopy.searchScreens.mockImplementation(() => {
      throw new Error("Too many requests");
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await search("segfault");
    await screenSearchSettled();
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-asking"]);
    expect(document.querySelector("[data-testid=canopy-search-incomplete]")).toBeNull();

    act(() => useCanopyStore.setState({ snapshot: { ...canopySnapshot, refreshedAt: NOW + 1 } }));
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(2);
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-asking"]);
    expect(document.querySelector("[data-testid=canopy-search-incomplete]")?.textContent).toContain(
      "Couldn't search terminals"
    );

    // What one query found is never carried into another.
    await search("segv");
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(3);
    expect(cards(container)).toHaveLength(0);
  });

  it("lets a terminal search in flight land through a refresh, never after a newer answer", async () => {
    const canopy = installElectron();
    const answers: Array<(ids: string[]) => void> = [];
    canopy.searchScreens.mockImplementation(
      () =>
        new Promise<string[]>((resolve) => {
          answers.push(resolve);
        })
    );
    const refresh = (at: number) =>
      act(() => useCanopyStore.setState({ snapshot: { ...canopySnapshot, refreshedAt: at } }));
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await search("segfault");
    await screenSearchSettled();
    refresh(NOW + 1);
    await screenSearchSettled();
    refresh(NOW + 2);
    await screenSearchSettled();
    expect(answers).toHaveLength(3);
    await act(async () => {
      answers[0]!(["asking"]);
    });
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-asking"]);
    await act(async () => {
      answers[2]!([]);
    });
    expect(cards(container)).toHaveLength(0);
    await act(async () => {
      answers[1]!(["asking"]);
    });
    expect(cards(container)).toHaveLength(0);

    // A search for a query says nothing once another is typed, even typed back.
    refresh(NOW + 3);
    await screenSearchSettled();
    await search("segv");
    await screenSearchSettled();
    await search("segfault");
    await screenSearchSettled();
    expect(answers).toHaveLength(6);
    await act(async () => {
      answers[3]!(["asking"]);
    });
    expect(cards(container)).toHaveLength(0);
    await act(async () => {
      answers[5]!([]);
    });
    expect(cards(container)).toHaveLength(0);
  });

  it("keeps a host's earlier hit when a newer search of it failed first (#17594)", async () => {
    const canopy = installElectron();
    const answers: Array<{ resolve: (ids: string[]) => void; reject: (error: Error) => void }> = [];
    canopy.searchScreens.mockImplementation(
      () =>
        new Promise<string[]>((resolve, reject) => {
          answers.push({ resolve, reject });
        })
    );
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await search("segfault");
    await screenSearchSettled();
    act(() => useCanopyStore.setState({ snapshot: { ...canopySnapshot, refreshedAt: NOW + 1 } }));
    await screenSearchSettled();
    expect(answers).toHaveLength(2);
    await act(async () => {
      answers[1]!.reject(new Error("Too many requests"));
    });
    expect(cards(container)).toHaveLength(0);
    // The older search found it: shown, and the newer failure still said.
    await act(async () => {
      answers[0]!.resolve(["asking"]);
    });
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-asking"]);
    expect(document.querySelector("[data-testid=canopy-search-incomplete]")).not.toBeNull();
  });

  it("selects the top terminal match, wherever the selection was before", async () => {
    const canopy = installElectron();
    canopy.searchScreens.mockImplementation(async (targets) =>
      targets.map((target) => target.runId).filter((runId) => runId !== "waiting")
    );
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const input = searchInput();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selectedRun(container)).toBe(cards(container)[2]!.id.replace(/^canopy-card-/, ""));

    await search("segfault");
    await screenSearchSettled();
    const shown = cards(container);
    expect(shown).toHaveLength(2);
    expect(selectedRun(container)).toBe(shown[0]!.id.replace(/^canopy-card-/, ""));
  });

  it("asks nothing of a terminal for words past what main takes", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await search(Array.from({ length: 17 }, (_, index) => `word${index}`).join(" "));
    await screenSearchSettled();
    expect(canopy.searchScreens).not.toHaveBeenCalled();
    expect(cards(container)).toHaveLength(0);
    // Said, not dropped unsaid, and tied to the field.
    expect(searchNotes()).toEqual([
      `Terminals aren't searched for more than ${CANOPY_SEARCH_MAX_TERMS} words of one alternative`,
    ]);
    expect(searchInput().getAttribute("aria-describedby")).toBe("canopy-search-notes");
  });

  it("lists the runs matching any item of a list, asking terminals for each item left", async () => {
    const snapshot = {
      ...canopySnapshot,
      cards: [stuckCard("working"), { ...stuckCard("waiting"), headline: "Review of dfat-xth8" }],
    };
    useCanopyStore.setState({ snapshot });
    const canopy = installElectron(snapshot);
    canopy.searchScreens.mockImplementation(async (targets) =>
      targets
        .filter((target) => target.orTerms?.some((words) => words.includes("dfat-vjv0")))
        .map((target) => target.runId)
    );
    const { container } = render(<CanopyView frame={frame} />);
    await frames();

    await search("dfat-xth8, failing install, fallback-review: dfat-vjv0");
    // Each item on its own names a run: together they name both, not neither.
    expect(
      cards(container)
        .map((card) => card.id)
        .sort()
    ).toEqual(["canopy-card-waiting", "canopy-card-working"]);
    await screenSearchSettled();
    expect(canopy.searchScreens).toHaveBeenCalledTimes(1);
    // Only the run whose names hold no item is asked, for every item.
    expect(canopy.searchScreens.mock.calls[0]![0]).toEqual([
      {
        runId: "asking",
        spawnedAt: expect.any(Number),
        terms: ["dfat-xth8"],
        orTerms: [
          ["failing", "install"],
          ["fallback-review:", "dfat-vjv0"],
        ],
      },
    ]);
    expect(cards(container)).toHaveLength(3);
    expect(searchNotes()).toEqual([]);
  });

  it("names the items of a list past those a search takes", async () => {
    const canopy = installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    await search(
      Array.from({ length: CANOPY_SEARCH_MAX_ALTERNATIVES + 2 }, (_, index) => `item${index}`).join(
        ", "
      )
    );
    await screenSearchSettled();
    expect(searchNotes()).toEqual([
      `Only the first ${CANOPY_SEARCH_MAX_ALTERNATIVES} of ${CANOPY_SEARCH_MAX_ALTERNATIVES + 2} alternatives are searched`,
    ]);
    const targets = canopy.searchScreens.mock.calls[0]![0];
    expect(1 + (targets[0]!.orTerms?.length ?? 0)).toBe(CANOPY_SEARCH_MAX_ALTERNATIVES);
  });

  it("pastes a column of names as a list", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const input = searchInput();
    input.focus();
    const paste = (text: string) => {
      const event = createEvent.paste(input, { clipboardData: { getData: () => text } });
      act(() => {
        fireEvent(input, event);
      });
      return event.defaultPrevented;
    };

    // A single line is the field's own to paste.
    expect(paste("dfat-xth8")).toBe(false);
    expect(searchInput().value).toBe("");

    // The field and the search stay one: clearing what was pasted clears the search.
    expect(paste("zzz\n")).toBe(true);
    expect(searchInput().value).toBe("zzz");
    expect(cards(container)).toHaveLength(0);
    await search("");
    expect(cards(container)).toHaveLength(3);

    expect(paste("dfat-xth8\r\ncocto-claude\n\nfallback-review: dfat-vjv0\n")).toBe(true);
    expect(searchInput().value).toBe("dfat-xth8, cocto-claude, fallback-review: dfat-vjv0");

    // Over a selection, in its place, with the caret after what went in.
    await search("foo bar");
    searchInput().setSelectionRange(3, 4);
    expect(paste("\n")).toBe(true);
    expect(searchInput().value).toBe("foo, bar");
    expect([searchInput().selectionStart, searchInput().selectionEnd]).toEqual([5, 5]);

    // Where the editor can type it in, it goes in as typed, undo and all.
    const own = Object.getOwnPropertyDescriptor(document, "execCommand");
    const insertText = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { value: insertText, configurable: true });
    try {
      expect(paste("a\nb")).toBe(true);
      expect(insertText).toHaveBeenCalledWith("insertText", false, "a, b");
      expect(searchInput().value).toBe("foo, bar");
    } finally {
      if (own) Object.defineProperty(document, "execCommand", own);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("comes back to the search with / from a row", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const input = searchInput();
    fireEvent.keyDown(input, { key: "Tab" });
    const row = cards(container)[0]!;
    expect(document.activeElement).toBe(row);
    fireEvent.keyDown(row, { key: "/" });
    expect(document.activeElement).toBe(input);
  });

  it("starts each opening with an empty search", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await search("waiting");
    act(() => useCanopyStore.getState().close());
    act(() => useCanopyStore.setState({ isOpen: true }));
    await frames();
    expect(searchInput().value).toBe("");
    expect(cards(container)).toHaveLength(3);
  });
});

describe("CanopyView", () => {
  it("opens on the pitch with the reader off, with no reading callout or status-bar offer", async () => {
    const off = { ...canopySnapshot, activated: false, cards: [], glances: [] };
    const canopy = installElectron(off);
    useCanopyStore.setState({ snapshot: off });
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    expect(surface.querySelector(".canopy-frame #canopy-pitch-title")).not.toBeNull();
    // The agents Daintree observes wait behind it, unlisted, and nothing else asks first.
    expect(surface.querySelector("[role=listbox]")).toBeNull();
    expect(readingCallout()).toBeNull();
    expect(surface.querySelector("[data-canopy-status]")).toBeNull();
    expect(readingAsks()).toEqual(["Turn on Canopy"]);
    expect(canopy.setMode).not.toHaveBeenCalled();
  });

  it("turns reading on from the pitch's one ask, with nothing further to confirm", async () => {
    const off = { ...canopySnapshot, activated: false, cards: [], glances: [] };
    const canopy = installElectron(off);
    let answer: () => void = () => {};
    canopy.setMode.mockImplementationOnce(
      (mode) =>
        new Promise((resolve) => {
          answer = () => resolve({ ...off, mode, modeRevision: 5, activated: mode === "on" });
        })
    );
    useCanopyStore.setState({ snapshot: off });
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    expect(readingAsks()).toEqual(["Turn on Canopy"]);
    const turnOn = screenButton(surface, "Turn on Canopy");
    await act(async () => {
      fireEvent.click(turnOn);
    });
    // A second press while the first is under way asks for nothing more.
    await act(async () => {
      fireEvent.click(turnOn);
    });
    await act(async () => {
      answer();
    });
    await frames();
    expect(canopy.setMode).toHaveBeenCalledTimes(1);
    expect(canopy.setMode).toHaveBeenCalledWith("on");
    // Straight to the user's own agents: no second offer stands between.
    expect(document.getElementById("canopy-pitch-title")).toBeNull();
    expect(
      document.querySelectorAll(`${CANOPY_SURFACE} [role=listbox] [data-canopy-card]`).length
    ).toBeGreaterThan(0);
    expect(readingCallout()).toBeNull();
    expect(readingAsks()).toEqual([]);
  });

  it("keeps the list at the width the user chose, under the offer as in the inbox", async () => {
    const off = { ...canopySnapshot, activated: false };
    installElectron(off);
    useCanopyStore.setState({ snapshot: off, listWidth: 600 });
    render(<CanopyView frame={frame} />);
    await frames();
    const listWidth = () =>
      document
        .querySelector<HTMLElement>(`${CANOPY_SURFACE} .canopy-list-column`)!
        .style.getPropertyValue("--canopy-list-width");
    expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
    expect(listWidth()).toBe("600px");
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    await act(async () => {
      fireEvent.click(screenButton(surface, "Turn on Canopy"));
    });
    await frames();
    expect(document.querySelector("[data-testid=canopy-list-resize]")).not.toBeNull();
    expect(listWidth()).toBe("600px");
  });

  it("leaves reading off when the window closes on the pitch, and shows it on the next opening", async () => {
    const off = { ...canopySnapshot, mode: "unset" as const, activated: false };
    const canopy = installElectron(off);
    useCanopyStore.setState({ snapshot: off, mode: "unset" });
    const first = render(<CanopyView frame={frame} />);
    await frames();
    expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
    // The window's own control closes it, taking the inbox with it; the next one mounts afresh.
    first.unmount();
    expect(useCanopyStore.getState().isOpen).toBe(false);
    render(<CanopyView frame={frame} />);
    await frames();
    expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
    expect(readingAsks()).toEqual(["Turn on Canopy"]);
    expect(canopy.setMode).not.toHaveBeenCalled();
  });

  it("offers no reading callout or status-bar offer over the inbox with the reader on", async () => {
    installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    expect(document.querySelector("[data-canopy-card]")).not.toBeNull();
    expect(readingCallout()).toBeNull();
    expect(readingAsks()).toEqual([]);
  });

  it("opens on the pitch with the reader off and no agent running, never an empty inbox", async () => {
    const off = { ...canopySnapshot, activated: false, cards: [], glances: [] };
    installElectron(off);
    useCanopyStore.setState({ snapshot: off });
    useFleetSnapshotStore.setState({
      snapshot: { ...useFleetSnapshotStore.getState().snapshot!, runs: [] },
    });
    render(<CanopyView frame={frame} />);
    await frames();
    expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
    expect(document.body.textContent).not.toContain("Launch an agent from the toolbar");
    expect(document.querySelector("[data-canopy-status]")).toBeNull();
    expect(readingAsks()).toEqual(["Turn on Canopy"]);
  });

  it("shows the pitch over a reading callout put away before", async () => {
    const off = { ...canopySnapshot, activated: false };
    installElectron(off);
    useCanopyStore.setState({ snapshot: off, readingOfferDismissed: true });
    render(<CanopyView frame={frame} />);
    await frames();
    expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
    expect(readingAsks()).toEqual(["Turn on Canopy"]);
  });

  it("reads nothing until the user turns it on, showing a demo and what turning it on does", async () => {
    const canopy = installElectron({ ...canopySnapshot, activated: false });
    useCanopyStore.setState({ snapshot: { ...canopySnapshot, activated: false } });
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    // What turning it on does, and how to stop, said where it is turned on.
    expect(surface.textContent).toContain("Nothing it reads leaves this computer.");
    expect(surface.textContent).toContain("Settings > Canopy");
    expect(surface.textContent).not.toMatch(/servers|paid|beta|privacy/i);
    expect(within(document.body).getByRole("region", { name: CANOPY_TITLE })).toBeTruthy();
    // The keyboard lands on the offer's heading: Enter alone agrees to nothing.
    expect(document.activeElement?.id).toBe("canopy-pitch-title");
    // The demo's made-up agents, never the user's own runs, and nothing streamed.
    const rows = [...surface.querySelectorAll<HTMLElement>("[data-canopy-card]")];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.id.startsWith("canopy-demo-"))).toBe(true);
    expect(rows.every((row) => row.closest("[inert]") !== null)).toBe(true);
    expect(surface.querySelector("[role=listbox]")).toBeNull();
    expect(surface.querySelector("[data-canopy-terminal]")).toBeNull();

    await act(async () => {
      fireEvent.click(screenButton(surface, "Turn on Canopy"));
    });
    expect(canopy.setMode).toHaveBeenCalledWith("on");
    // On: the user's own agents, in the inbox.
    expect(document.querySelector(`${CANOPY_SURFACE} [role=listbox]`)).not.toBeNull();
    expect(within(document.body).getByRole("region", { name: CANOPY_TITLE })).toBeTruthy();
  });

  it("hides Canopy from its offer, closing it with a way back", async () => {
    const off = {
      ...canopySnapshot,
      mode: "unset" as const,
      activated: false,
    };
    const canopy = installElectron(off);
    useCanopyStore.setState({ snapshot: off, mode: "unset" });
    const notifySpy = vi.mocked(notify);
    notifySpy.mockClear();
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    await act(async () => {
      fireEvent.click(screenButton(surface, "Hide Canopy"));
    });
    expect(canopy.setMode).toHaveBeenCalledWith("hidden");
    expect(useCanopyStore.getState()).toMatchObject({ isOpen: false, mode: "hidden" });
    const [options] = notifySpy.mock.calls.at(-1)!;
    expect(options).toMatchObject({
      title: "Canopy hidden",
      message: "Show it again from Settings > Canopy.",
    });

    await act(async () => {
      options.action!.onClick();
    });
    // Against the revision the hide left: main changes nothing if Canopy has moved on since.
    expect(canopy.setMode).toHaveBeenLastCalledWith("unset", 5);
    expect(useCanopyStore.getState().mode).toBe("unset");
  });

  it("undoes against its own hide, never a later one it heard of since", async () => {
    const off = {
      ...canopySnapshot,
      mode: "unset" as const,
      activated: false,
    };
    const canopy = installElectron(off);
    useCanopyStore.setState({ snapshot: off, mode: "unset" });
    const notifySpy = vi.mocked(notify);
    notifySpy.mockClear();
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    await act(async () => {
      fireEvent.click(screenButton(surface, "Hide Canopy"));
    });
    const [options] = notifySpy.mock.calls.at(-1)!;
    // Shown and hidden again from Settings while the toast is up.
    act(() => {
      useCanopyStore
        .getState()
        .applySnapshot({ ...off, mode: "unset", modeRevision: 6, sequence: 10 });
      useCanopyStore
        .getState()
        .applySnapshot({ ...off, mode: "hidden", modeRevision: 7, sequence: 11 });
    });
    await act(async () => {
      options.action!.onClick();
    });
    // Main refuses it: revision 5 is no longer where Canopy stands.
    expect(canopy.setMode).toHaveBeenLastCalledWith("unset", 5);
  });

  it("says where to show Canopy when its Undo fails", async () => {
    const off = {
      ...canopySnapshot,
      mode: "unset" as const,
      activated: false,
    };
    const canopy = installElectron(off);
    useCanopyStore.setState({ snapshot: off, mode: "unset" });
    const notifySpy = vi.mocked(notify);
    notifySpy.mockClear();
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    await act(async () => {
      fireEvent.click(screenButton(surface, "Hide Canopy"));
    });
    const [options] = notifySpy.mock.calls.at(-1)!;
    canopy.setMode.mockRejectedValueOnce(new Error("rate limited"));
    await act(async () => {
      options.action!.onClick();
    });
    const [failure] = notifySpy.mock.calls.at(-1)!;
    expect(failure).toMatchObject({ type: "error", title: "Couldn't show Canopy" });
    failure.action!.onClick();
    expect(dispatchMock).toHaveBeenLastCalledWith(
      "app.settings.openTab",
      { tab: "canopy" },
      { source: "user" }
    );
  });

  it("keeps the offer open, saying so, when hiding Canopy fails", async () => {
    const off = {
      ...canopySnapshot,
      mode: "unset" as const,
      activated: false,
    };
    const canopy = installElectron(off);
    canopy.setMode.mockRejectedValueOnce(new Error("rate limited"));
    useCanopyStore.setState({ snapshot: off, mode: "unset" });
    vi.mocked(notify).mockClear();
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    await act(async () => {
      fireEvent.click(screenButton(surface, "Hide Canopy"));
    });
    expect(useCanopyStore.getState().isOpen).toBe(true);
    expect(surface.textContent).toContain("Couldn't hide Canopy. Try again.");
    expect(vi.mocked(notify)).not.toHaveBeenCalled();
  });

  it("shows a pressed refresh as busy until it is done", async () => {
    const canopy = installElectron();
    let done!: () => void;
    canopy.refresh.mockImplementation(() => new Promise<void>((resolve) => (done = resolve)));
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    const button = surface.querySelector<HTMLElement>('button[aria-label="Refresh"]')!;
    expect(button.getAttribute("aria-busy")).toBeNull();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      done();
    });
    expect(button.getAttribute("aria-busy")).toBeNull();
  });

  it("keeps the panel's keys behind a button rather than a standing footer", async () => {
    installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    expect(document.body.textContent).not.toContain("Take the first choice");
    const button = surface.querySelector<HTMLElement>('button[aria-label="Keyboard shortcuts"]')!;
    await act(async () => {
      fireEvent.click(button);
    });
    expect(document.body.textContent).toContain("Take the first choice");
    // In Canopy's window its key goes back to the project window, never opening or closing it.
    const labels = [...document.querySelectorAll("dd")].map((dd) => dd.textContent);
    expect(labels).toContain("Back to the last project window");
    expect(labels).not.toContain("Open or close Canopy");
    // Every way the list moves, and what Cmd+W does where the keyboard is.
    expect(document.body.textContent).toContain("Move down or up");
    expect(document.body.textContent).toContain("First or last agent");
    expect(document.body.textContent).toContain("Close Canopy");
    // A window left open all day doesn't go away on Escape: it only clears the search.
    expect(labels).toContain("Clear the search");
    expect(labels).not.toContain("Clear the search, then close");
    // The pane takes the close binding (#16618), named in the reply's group; off
    // the Mac its Ctrl+W stays the shell's inside the terminal.
    const trash = [...document.querySelectorAll("dd")].find(
      (dd) => dd.textContent === "In a reply: trash the agent's terminal; Z takes it back"
    )!;
    expect(trash.closest("section")?.querySelector("h3")?.textContent).toBe(
      "In a reply or the terminal"
    );
    expect(
      [...trash.previousElementSibling!.querySelectorAll("kbd")].map((kbd) => kbd.textContent)
    ).toEqual(["Ctrl", "W"]);
    // Named with its keys in the reply's group, not the list's.
    const goTo = [...document.querySelectorAll("dd")].find(
      (dd) => dd.textContent === "In a reply: go to terminal"
    )!;
    expect(goTo.closest("section")?.querySelector("h3")?.textContent).toBe(
      "In a reply or the terminal"
    );
    expect(
      [...goTo.previousElementSibling!.querySelectorAll("kbd")].map((kbd) => kbd.textContent)
    ).toEqual(["Ctrl", "Alt", "Enter"]);
  });

  it("names the pane's close as the user has it bound, and none for a chord (#16618)", async () => {
    installElectron();
    const openSheet = async () => {
      const view = render(<CanopyView frame={frame} />);
      await frames();
      const button = document.querySelector<HTMLElement>(
        'button[aria-label="Keyboard shortcuts"]'
      )!;
      await act(async () => {
        fireEvent.click(button);
      });
      const rows = [...document.querySelectorAll("dd")].map((dd) => [
        dd.textContent,
        [...dd.previousElementSibling!.querySelectorAll("kbd")].map((kbd) => kbd.textContent),
      ]);
      view.unmount();
      return rows;
    };
    const closeCanopy = ["Close Canopy", ["Ctrl", "W"]];
    try {
      // A key the terminal doesn't own trashes from the terminal too.
      keybindingService.applyOverrides({ "terminal.close": ["Cmd+Shift+W"] });
      const rebound = await openSheet();
      expect(rebound).toContainEqual([
        "Trash the agent's terminal; Z takes it back",
        ["Ctrl", "Shift", "W"],
      ]);
      expect(rebound).toContainEqual(closeCanopy);

      // The terminal's paste key stays the terminal's, so the close works only in a reply.
      keybindingService.applyOverrides({ "terminal.close": ["Cmd+Shift+V"] });
      const paste = await openSheet();
      expect(paste).toContainEqual([
        "In a reply: trash the agent's terminal; Z takes it back",
        ["Ctrl", "Shift", "V"],
      ]);

      // A chord can't reach the pane, and an unbound close has no row.
      for (const combos of [["Cmd+K Cmd+W"], []]) {
        keybindingService.applyOverrides({ "terminal.close": combos });
        const rows = await openSheet();
        expect(rows.some(([label]) => /trash the agent's terminal/i.test(String(label)))).toBe(
          false
        );
        expect(rows).toContainEqual(closeCanopy);
      }
    } finally {
      keybindingService.applyOverrides({});
    }
  });

  it("steps to the next agent with ⌘↓ from inside its terminal, keeping the keyboard in the pane", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    expect(liveRun(container)).toBe("waiting");
    terminalInput(container).focus();
    fireEvent.keyDown(terminalInput(container), { key: "ArrowDown", metaKey: true });
    expect(liveRun(container)).toBe("asking");
    await frames();
    expect(document.activeElement).toBe(terminalInput(container));
    // Clamped at the top rather than wrapping.
    fireEvent.keyDown(terminalInput(container), { key: "ArrowUp", metaKey: true });
    fireEvent.keyDown(terminalInput(container), { key: "ArrowUp", metaKey: true });
    expect(liveRun(container)).toBe("waiting");
  });

  it("leaves ⌘↓ to an input method composing in the terminal", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    terminalInput(container).focus();
    fireEvent.keyDown(terminalInput(container), {
      key: "ArrowDown",
      metaKey: true,
      isComposing: true,
    });
    expect(liveRun(container)).toBe("waiting");
  });

  it("steps between agents with Alt+↑/↓ off the Mac, and leaves Ctrl+↑/↓ to the terminal", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    fireEvent.keyDown(first!, { key: "ArrowDown", ctrlKey: true });
    expect(liveRun(container)).toBe("waiting");
    fireEvent.keyDown(first!, { key: "ArrowDown", altKey: true });
    expect(liveRun(container)).toBe("asking");
    expect(document.activeElement).toBe(second);
  });

  it("archives a row from its hover button without moving the user off the row they are on", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, , third] = cards(container);
    act(() => third!.focus());
    await act(async () => {
      fireEvent.click(first!.querySelector<HTMLElement>("[data-canopy-row-archive]")!);
    });
    expect(canopy.archive).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
    expect(document.activeElement).toBe(third);
  });

  it("lets an answer that lands after the panel closed move nothing in the panel opened since", async () => {
    const canopy = installElectron({
      ...canopySnapshot,
      cards: [
        {
          ...stuckCard("waiting"),
          category: "approval",
          wordsCategory: "approval",
          question: "Do you want to proceed?",
          options: ["Yes", "No"],
          risk: "none",
        },
      ],
    });
    useCanopyStore.setState({
      snapshot: {
        ...canopySnapshot,
        cards: [
          {
            ...stuckCard("waiting"),
            category: "approval",
            wordsCategory: "approval",
            question: "Do you want to proceed?",
            options: ["Yes", "No"],
            risk: "none",
          },
        ],
      },
    });
    let settle!: () => void;
    const answer = vi.fn(
      (_runId: string, _target: { spawnedAt: number }, _label: string) =>
        new Promise<void>((resolve) => (settle = resolve))
    );
    Object.assign(canopy, { answer });
    const before = render(<CanopyView frame={frame} />);
    await frames();
    const row = cards(before.container).find((card) => card.id.includes("waiting"))!;
    act(() => row.focus());
    await act(async () => {
      fireEvent.keyDown(row, { key: "1" });
    });
    expect(answer).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 }, "Yes");
    before.unmount();

    const after = render(<CanopyView frame={frame} />);
    await frames();
    const chosen = cards(after.container).find((card) => card.id.includes("working"))!;
    act(() => chosen.focus());
    await act(async () => settle());
    expect(document.activeElement).toBe(chosen);
  });

  describe("after a reply or an answer", () => {
    const approvalCard = (runId: string): CanopyCard => ({
      ...stuckCard(runId),
      category: "approval",
      wordsCategory: "approval",
      question: "Do you want to proceed?",
      options: ["Yes", "No"],
      risk: "none",
    });

    beforeEach(() => {
      pane.stream = null;
      pane.reply = null;
      pane.editable = true;
      useFleetSnapshotStore.setState({
        snapshot: {
          runs: [
            run("waiting", {
              agentState: "waiting",
              waitingReason: "approval",
              since: NOW - 60_000,
              title: "Approve the migration",
            }),
            run("asking", {
              agentState: "waiting",
              waitingReason: "question",
              since: NOW - 40_000,
              title: "Pick a port",
            }),
            run("working", { agentState: "working", since: NOW - 30_000, title: "Tidy the store" }),
          ],
          changedAt: NOW,
          degraded: false,
          lastSuccessfulAt: NOW,
        },
      });
    });

    /** The first row chosen, its terminal's stream open and its reply loaded. */
    async function replyingTo(snapshot: CanopySnapshot = canopySnapshot) {
      const canopy = installElectron(snapshot);
      useCanopyStore.setState({ snapshot });
      const terminalSubmit = vi.fn(async (..._args: unknown[]) => {});
      const terminalSendKey = vi.fn(async (..._args: unknown[]) => {});
      Object.assign(canopy, { terminalSubmit, terminalSendKey });
      const view = render(<CanopyView frame={frame} />);
      await frames();
      const first = cards(view.container)[0]!;
      act(() => first.focus());
      await act(async () => pane.stream!({ watchId: 7, ended: false, secretPrompt: false }));
      await vi.waitFor(() => expect(pane.reply).not.toBeNull());
      const moveOnLine = () =>
        document.querySelector<HTMLElement>("[data-canopy-move-on]")?.textContent ?? null;
      const replyEditor = () => document.querySelector<HTMLElement>("[data-reply-editor]")!;
      return { ...view, canopy, first, terminalSubmit, moveOnLine, replyEditor };
    }

    afterEach(() => {
      pane.editable = false;
      pane.expanded = false;
    });

    it("leaves the agent step to a dialog drawn from a card, the reply's expanded editor included", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      pane.expanded = true;
      const { container, replyEditor } = await replyingTo();
      expect(liveRun(container)).toBe("waiting");
      const expanded = document.querySelector<HTMLTextAreaElement>(
        "textarea[aria-label='Expanded editor']"
      )!;
      expect(container.contains(expanded)).toBe(false);
      act(() => expanded.focus());

      for (const key of ["ArrowDown", "ArrowUp"]) {
        const press = createEvent.keyDown(expanded, { key, metaKey: true });
        fireEvent(expanded, press);
        expect(press.defaultPrevented).toBe(false);
      }
      await frames();
      expect(liveRun(container)).toBe("waiting");
      expect(document.activeElement).toBe(expanded);
      expect(document.body.contains(expanded)).toBe(true);

      // The same chord from the reply inside the panel still steps.
      act(() => replyEditor().focus());
      fireEvent.keyDown(replyEditor(), { key: "ArrowDown", metaKey: true });
      expect(liveRun(container)).toBe("asking");
    });

    it("stays on the agent a reply was sent to, the keyboard in its reply", async () => {
      const { container, terminalSubmit, replyEditor } = await replyingTo();
      expect(liveRun(container)).toBe("waiting");
      const editor = replyEditor();
      act(() => editor.focus());

      await act(async () => {
        await pane.reply!.submitText("Yes, go ahead", []);
      });
      await frames();

      expect(terminalSubmit).toHaveBeenCalledWith(7, "Yes, go ahead", undefined);
      expect(liveRun(container)).toBe("waiting");
      expect(selectedRun(container)).toBe("waiting");
      expect(document.activeElement).toBe(editor);
    });

    it("moves on with ⌘↩ to the agent the reply names, into its reply, and names none past the last", async () => {
      const { container, moveOnLine, replyEditor } = await replyingTo();
      // On the row ⌘↩ sends nothing, so the line under the reply names it only from there.
      expect(moveOnLine()).toBe("");
      act(() => replyEditor().focus());
      expect(moveOnLine()).toContain("Send and go to");
      expect(moveOnLine()).toContain("Pick a port");

      const route = pane.reply!.modEnterSend!();
      await act(async () => {
        await route.submitText("Yes, go ahead", []);
      });
      await frames();

      expect(liveRun(container)).toBe("asking");
      expect(selectedRun(container)).toBe("asking");
      expect(document.activeElement?.hasAttribute("data-reply-editor")).toBe(true);
      expect(document.activeElement?.closest("[data-canopy-detail]")?.id).toBe(
        "canopy-detail-asking"
      );
      // Nothing below needs the user: ⌘↩ from here would send and stay.
      expect(moveOnLine()).toBe("");
    });

    it("names on the card only the keys that act from where the keyboard is (#16173)", async () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      const snapshot = { ...canopySnapshot, cards: [approvalCard("waiting")] };
      const { container, replyEditor } = await replyingTo(snapshot);
      const announced = (text: string) =>
        [...document.querySelectorAll<HTMLElement>("[data-canopy-choices] button")]
          .find((button) => button.textContent?.includes(text))!
          .getAttribute("aria-keyshortcuts");

      // On the agent's row: its number, R and Enter all act.
      expect([announced("Yes"), announced("Reply"), announced("Go to terminal")]).toEqual([
        "1",
        "R",
        "Enter",
      ]);

      // In its reply a number and R type, and Enter sends: the reply's own chord goes instead.
      await act(async () => replyEditor().focus());
      expect([announced("Yes"), announced("Reply"), announced("Go to terminal")]).toEqual([
        null,
        null,
        "Meta+Alt+Enter",
      ]);

      // In the search only Enter acts on it.
      await act(async () => searchInput().focus());
      expect([announced("Yes"), announced("Reply"), announced("Go to terminal")]).toEqual([
        null,
        null,
        "Enter",
      ]);

      // Its live terminal keeps every key for the agent.
      await act(async () => terminalInput(container).focus());
      expect([announced("Yes"), announced("Reply"), announced("Go to terminal")]).toEqual([
        null,
        null,
        null,
      ]);

      // And the chord the reply names takes it there.
      await act(async () => replyEditor().focus());
      fireEvent.keyDown(replyEditor(), { key: "Enter", metaKey: true, altKey: true });
      await act(async () => {});
      expect(frame.goToRun).toHaveBeenCalledTimes(1);
      expect(frame.goToRun).toHaveBeenCalledWith({
        place: { hostId: null, runId: "waiting", workspaceId: "p1" },
        newWindow: false,
      });
    });

    it("stays when the agent ⌘↩ named was parked before the send landed", async () => {
      const { container } = await replyingTo();
      const route = pane.reply!.modEnterSend!();
      act(() => {
        const snapshot = useFleetSnapshotStore.getState().snapshot!;
        useFleetSnapshotStore.setState({
          snapshot: {
            ...snapshot,
            runs: snapshot.runs.map((r) =>
              r.runId === "asking" ? { ...r, park: { parkedAt: NOW } } : r
            ),
          },
        });
      });

      await act(async () => {
        await route.submitText("Yes, go ahead", []);
      });

      expect(liveRun(container)).toBe("waiting");
    });

    it("stays on the agent a choice answered, the keyboard on its row as the choice goes", async () => {
      const snapshot = { ...canopySnapshot, cards: [approvalCard("waiting")] };
      const { container, canopy } = await replyingTo(snapshot);
      const answer = vi.fn(
        async (_runId: string, _target: { spawnedAt: number }, _label: string) => {}
      );
      Object.assign(canopy, { answer });
      const yes = [...document.querySelectorAll<HTMLElement>("[data-canopy-choices] button")].find(
        (button) => button.textContent?.includes("Yes")
      )!;
      act(() => yes.focus());

      await act(async () => {
        fireEvent.click(yes);
      });

      expect(answer).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 }, "Yes");
      expect(liveRun(container)).toBe("waiting");
      expect(document.activeElement?.id).toBe("canopy-card-waiting");
    });

    it("leaves the keyboard on Reply when the user went there while the answer was on its way", async () => {
      const snapshot = { ...canopySnapshot, cards: [approvalCard("waiting")] };
      const { canopy } = await replyingTo(snapshot);
      let settle!: () => void;
      const answer = vi.fn(
        (_runId: string, _target: { spawnedAt: number }, _label: string) =>
          new Promise<void>((resolve) => (settle = resolve))
      );
      Object.assign(canopy, { answer });
      const choices = [...document.querySelectorAll<HTMLElement>("[data-canopy-choices] button")];
      const yes = choices.find((button) => button.textContent?.includes("Yes"))!;
      const reply = choices.find((button) => button.textContent?.includes("Reply"))!;
      act(() => yes.focus());
      await act(async () => {
        fireEvent.click(yes);
      });
      act(() => reply.focus());

      await act(async () => settle());

      expect(answer).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(reply);
    });
  });

  it("archives the selected run with E and moves the cursor on to the next", async () => {
    const canopy = installElectron();
    vi.mocked(notify).mockClear();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    await act(async () => {
      fireEvent.keyDown(first!, { key: "e" });
    });
    expect(canopy.archive).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
    expect(document.activeElement).toBe(second);
    // The user archived it and watched it go: no toast. Z takes it back.
    expect(vi.mocked(notify)).not.toHaveBeenCalled();
    fireEvent.keyDown(second!, { key: "z" });
    expect(canopy.unarchive).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
  });

  it("names an archive in an Undo line that takes it back, then goes away", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const canopy = installElectron();
      vi.mocked(notify).mockClear();
      const { container } = render(<CanopyView frame={frame} />);
      await frames();
      await act(async () => {
        fireEvent.keyDown(cards(container)[0]!, { key: "e" });
      });
      const line = () => container.ownerDocument.querySelector("[data-canopy-undo-line]");
      expect(line()?.textContent).toContain("Archived '");
      expect(vi.mocked(notify)).not.toHaveBeenCalled();
      const undo = [...line()!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!;
      await act(async () => {
        fireEvent.click(undo);
      });
      expect(canopy.unarchive).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
      expect(line()).toBeNull();
      // Z after the button finds it done.
      fireEvent.keyDown(cards(container)[0]!, { key: "z" });
      expect(canopy.unarchive).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the Undo line after ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      installElectron();
      const { container } = render(<CanopyView frame={frame} />);
      await frames();
      await act(async () => {
        fireEvent.keyDown(cards(container)[0]!, { key: "e" });
      });
      expect(container.ownerDocument.querySelector("[data-canopy-undo-line]")).not.toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(10_001);
      });
      expect(container.ownerDocument.querySelector("[data-canopy-undo-line]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renames the selected run from F2 on its row, in its title bar", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "F2" });
    await frames();
    const field = document.querySelector<HTMLInputElement>(
      "[data-canopy-detail] [data-canopy-rename] input"
    )!;
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: "auth fix" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(canopy.rename).toHaveBeenCalledWith(
      "waiting",
      { spawnedAt: NOW - 3_600_000 },
      "auth fix"
    );
    expect(useCanopyStore.getState().isOpen).toBe(true);
  });

  it("leaves a rename with Escape, and the panel stays open", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "F2" });
    await frames();
    const field = document.querySelector<HTMLInputElement>(
      "[data-canopy-detail] [data-canopy-rename] input"
    )!;
    fireEvent.change(field, { target: { value: "never mind" } });
    fireEvent.keyDown(field, { key: "Escape" });
    await frames();
    expect(document.querySelector("[data-canopy-rename]")).toBeNull();
    expect(canopy.rename).not.toHaveBeenCalled();
    expect(useCanopyStore.getState().isOpen).toBe(true);
    expect(document.activeElement?.getAttribute("aria-keyshortcuts")).toBe("F2");
  });

  it("takes an archive back with Z pressed before main has answered it", async () => {
    const canopy = installElectron();
    let land: (mark: unknown) => void = () => {};
    canopy.archive.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)));
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    fireEvent.keyDown(first!, { key: "e" });
    fireEvent.keyDown(second!, { key: "z" });
    expect(canopy.unarchive).not.toHaveBeenCalled();
    await act(async () => {
      land({
        runId: "waiting",
        spawnedAt: NOW - 3_600_000,
        turn: 1,
        readTurn: 1,
        markedUnreadAt: null,
        version: 2,
      });
    });
    expect(canopy.unarchive).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
  });

  it("undoes the newest action pressed, whichever main answers last", async () => {
    const canopy = installElectron();
    let land: (mark: unknown) => void = () => {};
    canopy.archive.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)));
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    fireEvent.keyDown(first!, { key: "e" });
    // U on the next run, answered before the archive is.
    await act(async () => {
      fireEvent.keyDown(second!, { key: "u" });
    });
    await act(async () => {
      land({
        runId: "waiting",
        spawnedAt: NOW - 3_600_000,
        turn: 1,
        readTurn: 1,
        markedUnreadAt: null,
        version: 2,
      });
    });
    // Holding Z undoes once; the repeat takes nothing more.
    fireEvent.keyDown(second!, { key: "z" });
    fireEvent.keyDown(second!, { key: "z", repeat: true });
    expect(canopy.restoreReads).toHaveBeenCalledTimes(1);
    expect(canopy.unarchive).not.toHaveBeenCalled();
  });

  it("takes back archiving the last run with Z, though the list is empty", async () => {
    useFleetSnapshotStore.setState({
      snapshot: {
        runs: [run("done", { agentState: "completed", since: NOW - 60_000 })],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await act(async () => {
      fireEvent.keyDown(cards(container)[0]!, { key: "e" });
    });
    act(() => {
      useCanopyStore.getState().applySnapshot({
        ...canopySnapshot,
        sequence: 50,
        dispositions: [{ runId: "done", spawnedAt: NOW - 3_600_000, kind: "archived", at: NOW }],
      });
    });
    await frames();
    // Focus went to Refresh in the header, outside the list.
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    const refresh = surface.querySelector<HTMLElement>('button[aria-label="Refresh"]')!;
    refresh.focus();
    fireEvent.keyDown(refresh, { key: "z" });
    expect(canopy.unarchive).toHaveBeenCalledWith("done", { spawnedAt: NOW - 3_600_000 });
  });

  it("lands in the search with the most urgent card selected, the arrows moving it", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    const input = searchInput();
    expect(document.activeElement).toBe(input);
    expect(first!.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(first!.id);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.activeElement).toBe(input);
    expect(second!.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(second!.id);
    expect(liveRun(container)).toBe(second!.getAttribute("id")!.replace(/^canopy-card-/, ""));
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(first!.getAttribute("aria-selected")).toBe("true");

    // Tab takes the keyboard down to the selected row, where the arrows move it.
    fireEvent.keyDown(input, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
    // Up off the top of the list is back in the search.
    fireEvent.keyDown(first!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(input);
  });

  it("names the project on every row, though every run is in the same one", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const rows = cards(container);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      const meta = row.querySelector("[data-canopy-where]");
      expect(meta?.textContent).toContain("🌳");
      expect(meta?.textContent).toContain("app");
    }
  });

  it("says above the pane which project and branch the selected agent is in", async () => {
    const canopy = installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    await act(async () => {});
    const place = document.querySelector<HTMLElement>("[data-canopy-place]");
    expect(place?.textContent).toContain("🌳");
    expect(place?.textContent).toContain("app");
    expect(place?.textContent).toContain("feature/waiting");
    expect(canopy.runBranch).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
  });

  it("keeps one place bar as the cursor moves, naming the run it lands on", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    fireEvent.keyDown(first!, { key: "ArrowDown" });
    fireEvent.keyDown(second!, { key: "ArrowDown" });
    await act(async () => {});
    const bars = document.querySelectorAll<HTMLElement>("[data-canopy-place]");
    expect(bars).toHaveLength(1);
    expect(bars[0]!.textContent).toContain("feature/working");
    const pane = document.querySelector<HTMLElement>("[data-canopy-detail]");
    expect(pane?.getAttribute("aria-describedby")).toBe(bars[0]!.id);
  });

  it("still names the folder when the branch can't be read", async () => {
    installElectron(canopySnapshot, async () => {
      throw new Error("Too many requests");
    });
    render(<CanopyView frame={frame} />);
    await frames();
    await act(async () => {});
    const place = document.querySelector<HTMLElement>("[data-canopy-place]");
    expect(place?.textContent).toContain("app");
    expect(place?.textContent).toContain("repo");
    expect(place?.textContent).toContain("in folder");
  });

  it("names the worktree instead when the folder has no branch to say", async () => {
    useFleetSnapshotStore.setState({
      snapshot: {
        runs: [
          run("detached", {
            cwd: "/worktrees/login-fix",
            spawnedAt: NOW - 1_234,
            agentState: "waiting",
            waitingReason: "approval",
            since: NOW - 60_000,
          }),
        ],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    installElectron(canopySnapshot, async () => null);
    render(<CanopyView frame={frame} />);
    await frames();
    await act(async () => {});
    const place = document.querySelector<HTMLElement>("[data-canopy-place]");
    expect(place?.textContent).toContain("app");
    expect(place?.textContent).toContain("login-fix");
    expect(place?.textContent).not.toContain("on branch");
  });

  it("tells main the panel is open, and closed again on unmount", async () => {
    const canopy = installElectron();
    const { unmount } = render(<CanopyView frame={frame} />);
    expect(canopy.setActive).toHaveBeenCalledWith(true);
    unmount();
    expect(canopy.setActive).toHaveBeenLastCalledWith(false);
  });

  it("hands the selected run to Go to terminal with Enter, staying open on it", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "Enter" });
    // Where it really is, a run of this window's own host, for the window to reach.
    expect(frame.goToRun).toHaveBeenCalledTimes(1);
    expect(frame.goToRun).toHaveBeenCalledWith({
      place: { hostId: null, runId: "waiting", workspaceId: "p1" },
      newWindow: false,
    });
    await act(async () => {});
    expect(useCanopyStore.getState().isOpen).toBe(true);
    expect(window.electron.window.close).not.toHaveBeenCalled();
  });

  it("looks at a run the arrow keys move onto, leaving the reading to the look", async () => {
    const canopy = installElectron({
      ...canopySnapshot,
      reads: [unreadMark("waiting", 2), unreadMark("asking", 1)],
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    canopy.markSeen.mockClear();
    fireEvent.keyDown(first!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    expect(liveRun(container)).toBe("asking");
    // A look begins there; arrowing past reads nothing by itself, unlike a click.
    expect(canopy.markSeen).toHaveBeenCalledWith("asking", true, "panel");
    expect(canopy.setRead).not.toHaveBeenCalled();
  });

  it("opens a run's terminal on a click, not a hover, and reads it through the turn it showed", async () => {
    const canopy = installElectron({
      ...canopySnapshot,
      reads: [unreadMark("waiting", 2), unreadMark("asking", 1)],
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first, second] = cards(container);
    expect(liveRun(container)).toBe("waiting");
    // Landing on the first run when the panel opens reads nothing by itself.
    expect(first!.getAttribute("data-unread")).toBe("true");
    expect(canopy.setRead).not.toHaveBeenCalled();

    fireEvent.pointerMove(second!);
    expect(liveRun(container)).toBe("waiting");

    fireEvent.click(first!);
    expect(canopy.setRead).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 }, true, 2);
    fireEvent.click(second!);
    expect(liveRun(container)).toBe("asking");
  });

  it("marks the selected run read or unread with U, and takes it back with Z", async () => {
    const canopy = installElectron({ ...canopySnapshot, reads: [unreadMark("waiting", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const [first] = cards(container);
    fireEvent.keyDown(first!, { key: "u" });
    expect(canopy.setRead).toHaveBeenLastCalledWith(
      "waiting",
      { spawnedAt: NOW - 3_600_000 },
      true,
      1
    );
    // The undo is offered once main has answered with what the change left.
    await act(async () => {});
    fireEvent.keyDown(first!, { key: "z" });
    expect(canopy.restoreReads).toHaveBeenCalledWith([
      { mark: unreadMark("waiting", 1), expectVersion: 2 },
    ]);
    // One deep: a second Z has nothing left to undo.
    fireEvent.keyDown(first!, { key: "z" });
    expect(canopy.restoreReads).toHaveBeenCalledTimes(1);
  });

  it("marks every unread run listed read with ⌥U, by the key's place rather than its character", async () => {
    const canopy = installElectron({
      ...canopySnapshot,
      reads: [unreadMark("waiting", 2), unreadMark("asking", 1)],
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    // On a Mac ⌥U is the umlaut dead key: the event carries no "u".
    fireEvent.keyDown(cards(container)[0]!, { key: "Dead", code: "KeyU", altKey: true });
    expect(canopy.markAllRead).toHaveBeenCalledWith([
      { runId: "waiting", spawnedAt: NOW - 3_600_000, turn: 2 },
      { runId: "asking", spawnedAt: NOW - 3_600_000, turn: 1 },
    ]);
  });

  it("filters to the unread, keeping a row read since until the filter is turned off", async () => {
    installElectron({ ...canopySnapshot, reads: [unreadMark("asking", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const ids = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    expect(ids()).toEqual(["waiting", "asking", "working"]);
    fireEvent.click(screenButton(container.ownerDocument.body, "Unread1"));
    expect(ids()).toEqual(["asking"]);
    // Read while listed: it stays, rather than vanishing under the user.
    act(() =>
      useCanopyStore.setState({
        snapshot: { ...canopySnapshot, reads: [{ ...unreadMark("asking", 1), readTurn: 1 }] },
      })
    );
    expect(ids()).toEqual(["asking"]);
    fireEvent.click(screenButton(container.ownerDocument.body, "Unread"));
    expect(ids()).toEqual(["waiting", "asking", "working"]);
  });

  it("says first what needs you, then what is unread", async () => {
    installElectron({ ...canopySnapshot, reads: [unreadMark("working", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    expect(container.ownerDocument.body.textContent).toContain("2 agents need you · 1 unread");
  });

  it("offers each row's actions on a right-click, with their keys", async () => {
    const canopy = installElectron({ ...canopySnapshot, reads: [unreadMark("waiting", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.contextMenu(cards(container)[0]!, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    expect(items.map((item) => item.firstChild?.textContent)).toEqual([
      "Go to terminal",
      "Reply",
      "Mark as read",
      "Read again",
      "Archive",
      "Rename…",
      "Park…",
      "Snooze…",
      "Trash terminal…",
    ]);
    expect(
      items
        .find((item) => item.textContent?.startsWith("Archive"))
        ?.getAttribute("aria-keyshortcuts")
    ).toBe("E");
    fireEvent.click(items.find((item) => item.textContent?.startsWith("Archive"))!);
    expect(canopy.archive).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
  });

  it("snoozes a run from the row's menu and wakes one that is snoozed", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.contextMenu(cards(container)[1]!, { clientX: 5, clientY: 5 });
    const trigger = (await within(document.body).findAllByRole("menuitem", { hidden: true })).find(
      (item) => item.textContent?.startsWith("Snooze")
    )!;
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const fifteen = await within(document.body).findByRole("menuitem", {
      name: "15 minutes",
      hidden: true,
    });
    fireEvent.click(fifteen);
    expect(fleetApi.snoozeRun).toHaveBeenCalledWith(
      cards(container)[1]!.id.replace(/^canopy-card-/, ""),
      "15m"
    );
    expect(fleetApi.parkRun).not.toHaveBeenCalled();
  });

  // Z takes back the newest action; a snooze, wake or unpark is one it can't,
  // so it must not reach past it to an archive done before.
  it.each<{
    action: string;
    aside: Partial<FleetRunRow>;
    path: string[];
    sent: () => (typeof fleetApi)["snoozeRun" | "unsnoozeRun" | "unparkRun"];
  }>([
    {
      action: "snooze",
      aside: {},
      path: ["Snooze…", "15 minutes"],
      sent: () => fleetApi.snoozeRun,
    },
    {
      action: "wake",
      aside: { snooze: { snoozedAt: NOW - 1000 } },
      path: ["Snooze…", "Wake now"],
      sent: () => fleetApi.unsnoozeRun,
    },
    {
      action: "unpark",
      aside: { park: { parkedAt: NOW - 1000 } },
      path: ["Unpark"],
      sent: () => fleetApi.unparkRun,
    },
  ])("leaves Z nothing to take back after a $action", async ({ aside, path, sent }) => {
    const fleet = useFleetSnapshotStore.getState().snapshot!;
    useFleetSnapshotStore.setState({
      snapshot: {
        ...fleet,
        runs: fleet.runs.map((r) => (r.runId === "asking" ? { ...r, ...aside } : r)),
      },
    });
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    await act(async () => {
      fireEvent.keyDown(cards(container)[0]!, { key: "e" });
    });
    expect(canopy.archive).toHaveBeenCalledTimes(1);
    const target = cards(container).find((card) => card.id.endsWith("asking"))!;
    fireEvent.contextMenu(target, { clientX: 5, clientY: 5 });
    for (const [step, name] of path.entries()) {
      const item = (await within(document.body).findAllByRole("menuitem", { hidden: true })).find(
        (candidate) => candidate.firstChild?.textContent === name
      )!;
      if (step < path.length - 1) fireEvent.keyDown(item, { key: "ArrowRight" });
      else fireEvent.click(item);
    }
    expect(sent()).toHaveBeenCalledTimes(1);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "z" });
    expect(canopy.unarchive).not.toHaveBeenCalled();
    expect(container.ownerDocument.querySelector("[data-canopy-undo-line]")).toBeNull();
  });

  // The menu hands focus back as it closes: a Park dialog opened before then
  // loses the keyboard to it, and its own close has nothing to return to.
  describe("Park from a menu", () => {
    const settle = async () => {
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        await frames();
      }
    };
    const parkDialog = async () =>
      (await within(document.body).findByTestId("park-run-dialog")).closest<HTMLElement>(
        "[role=dialog]"
      )!;
    /**
     * Chooses the item and runs frames before the menu has handed the
     * keyboard back, as a real menu's exit animation does: no dialog may open
     * before then. jsdom has no exit, so its hand-back would otherwise always
     * land before a dialog's first frame.
     */
    const choose = async (name: string) => {
      const item = await within(document.body).findByRole("menuitem", { name, hidden: true });
      vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
      try {
        act(() => {
          fireEvent.keyDown(item, { key: "Enter" });
          vi.advanceTimersToNextFrame();
          vi.advanceTimersToNextFrame();
        });
      } finally {
        vi.useRealTimers();
      }
      expect(within(document.body).queryByTestId("park-run-dialog")).toBeNull();
      await settle();
    };

    it("keeps the keyboard in the dialog from the row's menu, then gives it back to the row", async () => {
      installElectron();
      const { container } = render(<CanopyView frame={frame} />);
      await frames();
      // Twice: the first opening waits on the dialog's code, which can hide
      // the race; the second has it to hand.
      for (let opening = 0; opening < 2; opening++) {
        const row = cards(container)[1]!;
        act(() => row.focus());
        await frames();
        fireEvent.keyDown(row, { key: "F10", shiftKey: true });
        await choose("Park…");
        const dialog = await parkDialog();
        await settle();
        expect(dialog.contains(document.activeElement)).toBe(true);
        await act(async () => {
          fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", hidden: true }));
        });
        await vi.waitFor(() => expect(document.activeElement).toBe(cards(container)[1]));
      }
    });

    // Opening the dialog and cancelling it does nothing Z could reach past; a
    // park sent is the newest action, and Z can't take it back.
    it.each([
      { sent: false, unarchives: 1 },
      { sent: true, unarchives: 0 },
    ])("leaves Z to the archive before it unless a park is sent ($sent)", async (expected) => {
      const canopy = installElectron();
      const { container } = render(<CanopyView frame={frame} />);
      await frames();
      await act(async () => {
        fireEvent.keyDown(cards(container)[0]!, { key: "e" });
      });
      const row = cards(container)[1]!;
      act(() => row.focus());
      await frames();
      fireEvent.keyDown(row, { key: "F10", shiftKey: true });
      await choose("Park…");
      const dialog = await parkDialog();
      await act(async () => {
        fireEvent.click(
          within(dialog).getByRole("button", {
            name: expected.sent ? "Park" : "Cancel",
            hidden: true,
          })
        );
      });
      if (expected.sent) expect(fleetApi.parkRun).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(within(document.body).queryByTestId("park-run-dialog")).toBeNull()
      );
      fireEvent.keyDown(cards(container)[0]!, { key: "z" });
      expect(canopy.unarchive).toHaveBeenCalledTimes(expected.unarchives);
    });

    it("keeps the keyboard in the dialog from the pane's menu, then gives it back to its button", async () => {
      installElectron();
      const { container } = render(<CanopyView frame={frame} />);
      await frames();
      act(() => cards(container)[0]!.focus());
      await frames();
      const trigger = within(document.body).getByRole("button", {
        name: "Park or snooze",
        hidden: true,
      });
      // Twice, as from the row's menu: the second opening has the code to hand.
      for (let opening = 0; opening < 2; opening++) {
        act(() => trigger.focus());
        await act(async () => {
          fireEvent.keyDown(trigger, { key: "Enter" });
        });
        await choose("Park…");
        const dialog = await parkDialog();
        await settle();
        expect(dialog.contains(document.activeElement)).toBe(true);
        await act(async () => {
          fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", hidden: true }));
        });
        await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
      }
    });
  });

  it("offers Unpark only for a parked run, and lifts the park", async () => {
    installElectron();
    const fleet = useFleetSnapshotStore.getState().snapshot!;
    const target = fleet.runs[0]!.runId;
    useFleetSnapshotStore.setState({
      snapshot: {
        ...fleet,
        runs: fleet.runs.map((r) =>
          r.runId === target ? { ...r, park: { parkedAt: NOW - 1000 } as typeof r.park } : r
        ),
      },
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const parkedCard = cards(container).find((card) => card.id.endsWith(target))!;
    fireEvent.contextMenu(parkedCard, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    fireEvent.click(items.find((item) => item.textContent === "Unpark")!);
    expect(fleetApi.unparkRun).toHaveBeenCalledWith(target);
  });

  // The window's own title bar closes it, with the OS's control: a second one
  // in the header beside it would be a duplicate.
  it.each([
    {
      state: "the inbox",
      shows: "[role=listbox]",
      arrange: () => {
        installElectron();
      },
    },
    {
      state: "loading",
      shows: "[aria-busy=true]",
      arrange: () => {
        useCanopyStore.setState({ snapshot: null });
        installElectron().setActive.mockReturnValue(new Promise(() => {}));
      },
    },
    {
      state: "an outdated host",
      shows: "[data-canopy-host-outdated]",
      arrange: () => {
        const off = { ...canopySnapshot, activated: false, cards: [], glances: [] };
        useCanopyStore.setState({ snapshot: off, outdatedHost: true });
        installElectron(off).setActive.mockReturnValue(new Promise(() => {}));
      },
    },
    {
      state: "the pitch",
      shows: "#canopy-pitch-title",
      arrange: () => {
        const off = { ...canopySnapshot, activated: false, cards: [], glances: [] };
        useCanopyStore.setState({ snapshot: off });
        installElectron(off);
      },
    },
  ])("draws no close button of its own in $state", async ({ shows, arrange }) => {
    arrange();
    render(<CanopyView frame={frame} />);
    await frames();
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    expect(surface.querySelector(shows)).not.toBeNull();
    expect(surface.querySelector("[data-dialog-close]")).toBeNull();
    expect(within(surface).queryByRole("button", { name: /close/i })).toBeNull();
  });

  it("shows neither the offer nor the inbox until main says whether Canopy is on", async () => {
    useCanopyStore.setState({ snapshot: null });
    const canopy = installElectron();
    // Main hasn't answered yet.
    canopy.setActive.mockReturnValue(new Promise(() => {}));
    render(<CanopyView frame={frame} />);
    const surface = document.querySelector<HTMLElement>(CANOPY_SURFACE)!;
    expect(surface.textContent).not.toContain("Turn on Canopy");
    expect(surface.querySelector("[role=listbox]")).toBeNull();
    expect(surface.querySelector("[aria-busy=true]")).not.toBeNull();
    expect(within(document.body).getByRole("region", { name: CANOPY_TITLE })).toBeTruthy();
    // The keyboard waits inside the window's surface, on no control of the header.
    await frames();
    expect(document.activeElement).toBe(surface.querySelector("[aria-busy=true]"));
  });

  it("hands the keyboard straight from the loading panel to the inbox replacing it", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    try {
      useCanopyStore.setState({ snapshot: null });
      const canopy = installElectron();
      let answer: (snapshot: CanopySnapshot) => void = () => {};
      canopy.setActive.mockReturnValue(
        new Promise<CanopySnapshot>((resolve) => {
          answer = resolve;
        })
      );
      render(<CanopyView frame={frame} />);
      await frames();
      // Main answers: the inbox replaces the loading panel.
      await act(async () => {
        answer(canopySnapshot);
      });
      // Never left on what had it before, outside the inbox.
      expect(document.activeElement).not.toBe(opener);
      expect(document.activeElement?.closest(CANOPY_SURFACE)).not.toBeNull();
    } finally {
      opener.remove();
    }
  });

  it("goes from the loading panel straight to the pitch once main says reading is off", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    try {
      const off = { ...canopySnapshot, mode: "unset" as const, activated: false };
      useCanopyStore.setState({ snapshot: null, mode: "unset" });
      const canopy = installElectron(off);
      let answer: (snapshot: CanopySnapshot) => void = () => {};
      canopy.setActive.mockReturnValue(
        new Promise<CanopySnapshot>((resolve) => {
          answer = resolve;
        })
      );
      render(<CanopyView frame={frame} />);
      await frames();
      // Neither the pitch nor the inbox before main has said.
      expect(document.getElementById("canopy-pitch-title")).toBeNull();
      expect(document.querySelector("[role=listbox]")).toBeNull();
      await act(async () => {
        answer(off);
      });
      await frames();
      expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
      expect(document.querySelector("[role=listbox]")).toBeNull();
      expect(readingCallout()).toBeNull();
      expect(document.activeElement?.id).toBe("canopy-pitch-title");
    } finally {
      opener.remove();
    }
  });

  it("hands the keyboard to the offer when reading is turned off while the inbox is open", async () => {
    installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    expect(document.activeElement?.closest(CANOPY_SURFACE)).not.toBeNull();
    // Turned off from another view: the offer replaces the inbox.
    await act(async () => {
      useCanopyStore
        .getState()
        .applySnapshot({ ...canopySnapshot, mode: "unset", activated: false });
    });
    expect(document.getElementById("canopy-pitch-title")).not.toBeNull();
    expect(document.querySelector("[role=listbox]")).toBeNull();
    // The offer places the keyboard itself, on its heading, a frame in.
    await frames();
    expect(document.activeElement?.id).toBe("canopy-pitch-title");
  });

  it("reads a row's screen again from its menu, for a reading that looks wrong", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.contextMenu(cards(container)[0]!, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    await act(async () => {
      fireEvent.click(items.find((item) => item.textContent === "Read again")!);
    });
    expect(canopy.reread).toHaveBeenCalledWith("waiting", { spawnedAt: NOW - 3_600_000 });
  });

  it("says when status is unavailable, never that there are no agents", async () => {
    // Daintree can't see its agents: no claim that there are none.
    useFleetSnapshotStore.setState({
      snapshot: {
        ...useFleetSnapshotStore.getState().snapshot!,
        runs: [],
        degraded: true,
        lastSuccessfulAt: NOW - 120_000,
      },
    });
    installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    expect(document.body.textContent).toContain("Agent status is unavailable");
    expect(document.body.textContent).toContain("Can't tell who needs you right now");
    expect(document.body.textContent).not.toContain("No agents");
  });

  it("starts a rename in the pane from the row's menu", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.contextMenu(cards(container)[1]!, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    const rename = items.find((item) => item.textContent?.startsWith("Rename"))!;
    expect(rename.getAttribute("aria-keyshortcuts")).toBe("F2");
    fireEvent.click(rename);
    await frames();
    // The run it was asked for is the one open, its name ready to type over —
    // once the menu has finished handing focus about.
    await vi.waitFor(() =>
      expect(document.activeElement?.closest("[data-canopy-rename]")).not.toBeNull()
    );
    expect(document.activeElement?.closest("[data-canopy-detail]")?.id).toBe(
      `canopy-detail-${cards(container)[1]!.id.replace(/^canopy-card-/, "")}`
    );
  });

  it("arms Trash from the menu for the pane to confirm, rather than trashing at once", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.contextMenu(cards(container)[1]!, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    fireEvent.click(items.find((item) => item.textContent?.startsWith("Trash"))!);
    expect(canopy.trash).not.toHaveBeenCalled();
    // The run it named is open, its Trash armed — once the menu has closed:
    // the second press trashes it.
    await vi.waitFor(() => expect(liveRun(container)).toBe("asking"));
    await vi.waitFor(() =>
      expect(container.ownerDocument.body.textContent).toContain(
        "Press Trash terminal again to trash it"
      )
    );
    fireEvent.keyDown(cards(container)[1]!, { key: "Backspace", metaKey: true, ctrlKey: true });
    expect(canopy.trash).toHaveBeenCalledWith("asking", { spawnedAt: NOW - 3_600_000 });
  });

  // A right-press that takes no focus (on the row's hover Archive, say) leaves
  // the keyboard on the row it was on; the menu's close handing it back there
  // would select that row and take the Trash just armed away.
  it("keeps Trash armed for an unselected row once its menu has closed", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    act(() => cards(container)[0]!.focus());
    await frames();
    expect(liveRun(container)).toBe("waiting");
    fireEvent.contextMenu(cards(container)[1]!, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    fireEvent.click(items.find((item) => item.textContent?.startsWith("Trash"))!);
    await vi.waitFor(() =>
      expect(container.ownerDocument.body.textContent).toContain(
        "Press Trash terminal again to trash it"
      )
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await frames();
    expect(liveRun(container)).toBe("asking");
    expect(document.activeElement).toBe(cards(container)[1]);
    expect(container.ownerDocument.body.textContent).toContain(
      "Press Trash terminal again to trash it"
    );
    fireEvent.keyDown(cards(container)[1]!, { key: "Backspace", metaKey: true, ctrlKey: true });
    expect(canopy.trash).toHaveBeenCalledWith("asking", { spawnedAt: NOW - 3_600_000 });
  });

  it("offers no Undo for an archive main refused, only the error", async () => {
    const canopy = installElectron();
    canopy.archive.mockRejectedValueOnce(new Error("rate limited"));
    const notifySpy = vi.mocked(notify);
    notifySpy.mockClear();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "e" });
    await vi.waitFor(() => expect(notifySpy).toHaveBeenCalled());
    const titles = notifySpy.mock.calls.map(([options]) => options.title);
    expect(titles).toEqual(["Couldn't archive"]);
    fireEvent.keyDown(cards(container)[0]!, { key: "z" });
    expect(canopy.unarchive).not.toHaveBeenCalled();
  });

  it("announces nothing for an archive main refused without an error", async () => {
    const canopy = installElectron();
    canopy.archive.mockResolvedValueOnce(null);
    vi.mocked(notify).mockClear();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "e" });
    await act(async () => {});
    expect(vi.mocked(notify)).not.toHaveBeenCalled();
    fireEvent.keyDown(cards(container)[0]!, { key: "z" });
    expect(canopy.unarchive).not.toHaveBeenCalled();
  });

  it("forgets a Trash armed from the menu once the user moves to another run", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.contextMenu(cards(container)[0]!, { clientX: 5, clientY: 5 });
    const items = await within(document.body).findAllByRole("menuitem", { hidden: true });
    fireEvent.click(items.find((item) => item.textContent?.startsWith("Trash"))!);
    await vi.waitFor(() => expect(liveRun(container)).toBe("waiting"));
    fireEvent.click(cards(container)[1]!);
    fireEvent.click(cards(container)[0]!);
    // Back on it, one press only arms Trash again.
    fireEvent.keyDown(cards(container)[0]!, { key: "Backspace", metaKey: true, ctrlKey: true });
    expect(canopy.trash).not.toHaveBeenCalled();
  });

  it("counts what needs you across the whole inbox while the Unread filter is on", async () => {
    installElectron({ ...canopySnapshot, reads: [unreadMark("working", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.click(screenButton(container.ownerDocument.body, "Unread1"));
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-working"]);
    expect(container.ownerDocument.body.textContent).toContain("2 agents need you · 1 unread");
  });

  it("holds exactly the runs the header counts in the Needs you band, ahead of the rest", async () => {
    installElectron({ ...canopySnapshot, reads: [unreadMark("working", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const body = container.ownerDocument.body;
    const band = body.querySelector("[aria-labelledby=canopy-needs-you-label]")!;
    const rest = body.querySelector("[aria-labelledby=canopy-everything-else-label]")!;
    expect(band.querySelectorAll("[data-canopy-card]")).toHaveLength(2);
    expect([...rest.querySelectorAll("[data-canopy-card]")].map((card) => card.id)).toEqual([
      "canopy-card-working",
    ]);
    expect(body.textContent).toContain("2 agents need you");
  });

  it("says a filter hides what the header counts when the band is empty under Unread", async () => {
    installElectron({ ...canopySnapshot, reads: [unreadMark("working", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const body = container.ownerDocument.body;
    fireEvent.click(screenButton(body, "Unread1"));
    const band = body.querySelector("[aria-labelledby=canopy-needs-you-label]")!;
    expect(band.querySelectorAll("[data-canopy-card]")).toHaveLength(0);
    expect(bandWords()).toBe("2 agents need you, but a filter hides them");
  });

  it("takes the header count to the band and lifts the Unread filter that hides a member", async () => {
    installElectron({ ...canopySnapshot, reads: [unreadMark("working", 1)] });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const body = container.ownerDocument.body;
    fireEvent.click(screenButton(body, "Unread1"));
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-working"]);
    fireEvent.click(body.querySelector<HTMLElement>("[data-testid=canopy-needs-you-count]")!);
    await frames();
    expect(useCanopyStore.getState().unreadOnly).toBe(false);
    const first = body.querySelector("[aria-labelledby=canopy-needs-you-label] [data-canopy-card]");
    expect(first?.getAttribute("aria-selected")).toBe("true");
  });

  it("opens the selected row's menu from Shift+F10", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.keyDown(cards(container)[0]!, { key: "F10", shiftKey: true });
    expect(await within(document.body).findByRole("menu", { hidden: true })).not.toBeNull();
  });

  it("trashes the selected run from the list with its chord pressed twice", async () => {
    useFleetSnapshotStore.setState({
      snapshot: {
        runs: [run("done", { agentState: "completed", since: NOW - 60_000 })],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    const canopy = installElectron();
    canopy.trash.mockResolvedValue(7);
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    // Down from the search to the row, where Z undoes once the row is gone.
    fireEvent.keyDown(searchInput(), { key: "Tab" });
    fireEvent.keyDown(cards(container)[0]!, { key: "Backspace", metaKey: true, ctrlKey: true });
    // The first press only arms it.
    expect(canopy.trash).not.toHaveBeenCalled();
    vi.mocked(notify).mockClear();
    await act(async () => {
      fireEvent.keyDown(cards(container)[0]!, { key: "Backspace", metaKey: true, ctrlKey: true });
    });
    expect(canopy.trash).toHaveBeenCalledWith("done", { spawnedAt: NOW - 3_600_000 });
    // No toast: the panel's undo line names it, and it and Z take it back.
    expect(vi.mocked(notify)).not.toHaveBeenCalled();
    const line = container.ownerDocument.querySelector("[data-canopy-undo-line]");
    expect(line?.textContent).toContain("Trashed '");
    const undo = [...line!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!;
    await act(async () => {
      fireEvent.click(undo);
    });
    // By the receipt the trash gave, so only that trash of that terminal comes back.
    expect(canopy.untrash).toHaveBeenCalledWith(7);
    expect(container.ownerDocument.querySelector("[data-canopy-undo-line]")).toBeNull();
    // Z, pressed after the line's Undo, finds it done: once only.
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "z" });
    });
    expect(canopy.untrash).toHaveBeenCalledTimes(1);
  });

  it("says nothing needs you only once the open's readings are in, and qualifies it when reads fail", async () => {
    const working = {
      snapshot: {
        runs: [run("working", { agentState: "working", since: NOW - 30_000 })],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    };
    useFleetSnapshotStore.setState(working);
    // Opening, with the working run's first reading still under way.
    const owed = { ...canopySnapshot, busy: true };
    useCanopyStore.setState({ snapshot: owed });
    installElectron(owed);
    const first = render(<CanopyView frame={frame} />);
    await frames();
    // A conclusion held back is the header's own words in the band, never its all-clear.
    expect(summaryWords()).toContain("Checking who needs you…");
    expect(bandWords()).toBe("Checking who needs you…");
    first.unmount();

    useCanopyStore.setState({ isOpen: true });
    useFleetSnapshotStore.setState(working);
    const failing = { ...canopySnapshot, lastError: "Couldn't reach Canopy" };
    useCanopyStore.setState({ snapshot: failing });
    installElectron(failing);
    render(<CanopyView frame={frame} />);
    await frames();
    expect(summaryWords()).toContain("Nothing needs you that Canopy could read");
    expect(bandWords()).toBe("Nothing needs you that Canopy could read");
  });

  it('withholds "Nothing needs you" while a read waits to be retried or agent status is unavailable', async () => {
    const working = (degraded: boolean) => ({
      snapshot: {
        runs: [run("working", { agentState: "working", since: NOW - 30_000 })],
        changedAt: NOW,
        degraded,
        lastSuccessfulAt: NOW,
      },
    });
    useFleetSnapshotStore.setState(working(false));
    // A settled, calm reading, so only the retry holds the conclusion back.
    const calm = {
      ...stuckCard("working"),
      priority: 5,
      attentionScore: 5,
      headline: "Running the suite",
    };
    const retrying = { ...canopySnapshot, cards: [calm], waiting: "retrying" as const };
    useCanopyStore.setState({ snapshot: retrying });
    installElectron(retrying);
    const first = render(<CanopyView frame={frame} />);
    await frames();
    expect(summaryWords()).toContain("Checking who needs you…");
    expect(bandWords()).toBe("Checking who needs you…");
    // Once the retry is through, the conclusion stands: the header draws it and
    // the band settles it in words of its own.
    act(() => useCanopyStore.getState().applySnapshot({ ...canopySnapshot, cards: [calm] }));
    await frames();
    expect(summaryWords()).toBe("Nothing needs you");
    expect(document.body.textContent).not.toContain("Checking who needs you…");
    expect(bandWords()).toBe("No action needed");
    first.unmount();

    useCanopyStore.setState({ isOpen: true, snapshot: canopySnapshot });
    useFleetSnapshotStore.setState(working(true));
    installElectron();
    render(<CanopyView frame={frame} />);
    await frames();
    expect(summaryWords()).toContain("Can't tell who needs you right now");
    expect(bandWords()).toBe("Can't tell who needs you right now");
  });

  it("draws no heading over an empty band or over the rest, until the band has rows", async () => {
    const working = run("working", { agentState: "working", since: NOW - 30_000 });
    useFleetSnapshotStore.setState({
      snapshot: { runs: [working], changedAt: NOW, degraded: false, lastSuccessfulAt: NOW },
    });
    const calm = {
      ...stuckCard("working"),
      priority: 5,
      attentionScore: 5,
      headline: "Running the suite",
    };
    const settled = { ...canopySnapshot, cards: [calm] };
    useCanopyStore.setState({ snapshot: settled });
    installElectron(settled);
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const body = container.ownerDocument.body;
    const band = body.querySelector("[role=group][aria-labelledby=canopy-needs-you-label]")!;
    expect(bandWords()).toBe("No action needed");
    // Words, not options: outside the listbox, which still holds the run.
    expect(band.closest("[role=listbox]")).toBeNull();
    expect(band.querySelector("[role=option]")).toBeNull();
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-working"]);
    // Both groups keep their names for the screen reader; neither is drawn.
    const labelHidden = (id: string) => body.querySelector(`#${id}`)?.classList.contains("sr-only");
    expect(labelHidden("canopy-needs-you-label")).toBe(true);
    expect(labelHidden("canopy-everything-else-label")).toBe(true);
    expect(body.querySelector("[data-canopy-list]")!.hasAttribute("data-band-headings")).toBe(
      false
    );

    // An agent stops for the user: the band has a row, and both headings show.
    act(() =>
      useFleetSnapshotStore.setState({
        snapshot: {
          runs: [
            working,
            run("waiting", {
              agentState: "waiting",
              waitingReason: "approval",
              since: NOW - 10_000,
            }),
          ],
          changedAt: NOW + 1,
          degraded: false,
          lastSuccessfulAt: NOW,
        },
      })
    );
    await frames();
    expect(bandWords()).toBeNull();
    expect(labelHidden("canopy-needs-you-label")).toBe(false);
    expect(labelHidden("canopy-everything-else-label")).toBe(false);
    expect(body.querySelector("[data-canopy-list]")!.hasAttribute("data-band-headings")).toBe(true);
  });

  it("says nothing is unread in a line of its own, with when each comes back", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    fireEvent.click(screenButton(container.ownerDocument.body, "Unread"));
    await frames();
    expect(cards(container)).toHaveLength(0);
    const line = [...document.querySelectorAll("[data-canopy-empty-line]")].find(
      (candidate) => candidate.querySelector("p")?.textContent === "Nothing unread"
    );
    expect(line?.textContent).toBe(
      "Nothing unreadEach agent shows here again when it does something new"
    );
  });

  it("lists a working run with the rest and lands on the top of the list", async () => {
    useFleetSnapshotStore.setState({
      snapshot: {
        runs: [run("working", { agentState: "working", since: NOW - 30_000 })],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    expect(cards(container).map((card) => card.id)).toEqual(["canopy-card-working"]);
    expect(liveRun(container)).toBe("working");
    const body = container.ownerDocument.body;
    expect(body.querySelector("#canopy-needs-you-label")).not.toBeNull();
    expect(
      body.querySelector("[role=group][aria-labelledby=canopy-needs-you-label]")?.textContent
    ).toContain("Not every agent could be read yet");
    expect(body.querySelector("#canopy-everything-else-label")).not.toBeNull();
  });

  it("tells main when a look at the shown run starts and ends, and starts none while the window is away", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const marked = () => canopy.markSeen.mock.calls.map(([id, looking]) => `${id}:${looking}`);
    expect(marked()).toEqual(["waiting:true"]);
    fireEvent.click(cards(container)[1]!);
    expect(marked()).toEqual(["waiting:true", "waiting:false", "asking:true"]);
    // A snapshot landing re-renders the panel but is no new look.
    act(() => useCanopyStore.setState({ snapshot: { ...canopySnapshot, refreshedAt: NOW + 1 } }));
    expect(marked()).toEqual(["waiting:true", "waiting:false", "asking:true"]);

    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent.click(cards(container)[2]!);
    expect(marked()).toEqual(["waiting:true", "waiting:false", "asking:true", "asking:false"]);
  });

  it("holds the order under the pointer, and re-ranks once the user leaves it alone", async () => {
    installElectron();
    useCanopyStore.setState({
      order: {
        ids: ["waiting", "asking", "working"],
        rankedFor: canopySnapshot.refreshedAt,
        urgent: [],
        band: ["waiting", "asking"],
      },
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    expect(order()).toEqual(["waiting", "asking", "working"]);

    const list = container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!;
    fireEvent.pointerEnter(list);
    // A scan lands that reads the working agent above the question, though
    // not as an urgent ask: only the hold decides when it moves.
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          refreshedAt: NOW + 10_000,
          // The question read as less pressing than it looked, and the working
          // agent clearly above it.
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
          ],
        },
      })
    );
    expect(order()).toEqual(["waiting", "asking", "working"]);
    fireEvent.pointerLeave(list);
    // Not the moment the pointer leaves: the list was just ranked.
    expect(order()).toEqual(["waiting", "asking", "working"]);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(order()).toEqual(["waiting", "working", "asking"]);
  });

  it("places an ask that turns urgent at once, even under the pointer", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    expect(order()).toEqual(["waiting", "asking", "working"]);
    fireEvent.pointerEnter(container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!);
    act(() =>
      useCanopyStore.setState({
        snapshot: { ...canopySnapshot, refreshedAt: NOW + 10_000, cards: [stuckCard("working")] },
      })
    );
    expect(order()).toEqual(["working", "waiting", "asking"]);
  });

  it("lets a selected row that no longer needs the user leave the band at the next re-rank, kept selected and focused", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const body = container.ownerDocument.body;
    const band = () =>
      [
        ...body.querySelectorAll<HTMLElement>(
          "[aria-labelledby=canopy-needs-you-label] [data-canopy-card]"
        ),
      ].map((card) => card.id.replace("canopy-card-", ""));
    const list = body.querySelector<HTMLElement>("[role=listbox]")!;
    expect(band()).toEqual(["waiting", "asking"]);
    const asking = cards(container)[1]!;
    fireEvent.pointerDown(asking);
    fireEvent.pointerUp(asking);
    fireEvent.click(asking);
    act(() => asking.focus());
    expect(selectedRun(container)).toBe("asking");
    fireEvent.pointerEnter(list);
    // The reply lands as handled, with no scan behind it: under the pointer it
    // reads as replied where it is.
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          dispositions: [
            { runId: "asking", spawnedAt: NOW - 3_600_000, kind: "replied" as const, at: NOW },
          ],
        },
      })
    );
    expect(band()).toEqual(["waiting", "asking"]);
    expect(body.querySelector("#canopy-card-asking")?.textContent).toContain("Replied");
    // The count is live, and says the band is behind it.
    expect(summaryWords()).toBe("1 agent needs you · Not every agent is sorted yet");
    // However long the pointer stays.
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(band()).toEqual(["waiting", "asking"]);

    // Left alone, the list re-ranks, though the row is still selected: it
    // moves out of the band under the selection, the pane and the keyboard
    // staying with it, and the list doesn't scroll to follow it.
    const terminal = body.querySelector("[data-canopy-terminal]");
    expect(terminal).not.toBeNull();
    expect(document.activeElement).toBe(asking);
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    scrolled.mockClear();
    const focused = vi.spyOn(HTMLElement.prototype, "focus");
    fireEvent.pointerLeave(list);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(band()).toEqual(["waiting"]);
    expect(asking.isConnected).toBe(false);
    expect(selectedRun(container)).toBe("asking");
    expect(body.querySelector("[data-canopy-terminal]")).toBe(terminal);
    const moved = body.querySelector<HTMLElement>("#canopy-card-asking")!;
    expect(document.activeElement).toBe(moved);
    expect(focused.mock.calls.filter((_, index) => focused.mock.contexts[index] === moved)).toEqual(
      [[{ preventScroll: true }]]
    );
    expect(scrolled).not.toHaveBeenCalled();
    expect(summaryWords()).toBe("1 agent needs you");
  });

  it("brings the selected row into view when the keyboard is lost from anything but its own row", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const body = container.ownerDocument.body;
    expect(selectedRun(container)).toBe("waiting");
    // A control beside the list had the keyboard, and went away.
    const control = document.createElement("button");
    body.append(control);
    act(() => control.focus());
    control.remove();
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    scrolled.mockClear();
    act(() => useCanopyStore.setState({ snapshot: { ...canopySnapshot, refreshedAt: NOW + 1 } }));
    expect(document.activeElement?.id).toBe("canopy-card-waiting");
    expect(scrolled).toHaveBeenCalled();
  });

  it("gives the band as it is now on Refresh, whatever is selected", async () => {
    const canopy = installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const body = container.ownerDocument.body;
    const band = () =>
      [
        ...body.querySelectorAll<HTMLElement>(
          "[aria-labelledby=canopy-needs-you-label] [data-canopy-card]"
        ),
      ].map((card) => card.id.replace("canopy-card-", ""));
    const asking = body.querySelector<HTMLElement>("#canopy-card-asking")!;
    fireEvent.pointerDown(asking);
    fireEvent.pointerUp(asking);
    fireEvent.click(asking);
    expect(selectedRun(container)).toBe("asking");
    // Answered in its terminal: Daintree sees it working again, and nothing
    // records a reply.
    act(() =>
      useFleetSnapshotStore.setState({
        snapshot: {
          runs: [
            run("waiting", {
              agentState: "waiting",
              waitingReason: "approval",
              since: NOW - 60_000,
            }),
            run("asking", { agentState: "working", since: NOW }),
            run("working", { agentState: "working", since: NOW - 30_000 }),
          ],
          changedAt: NOW + 1,
          degraded: false,
          lastSuccessfulAt: NOW + 1,
        },
      })
    );
    // Just interacted with: the list holds.
    expect(band()).toEqual(["waiting", "asking"]);
    await act(async () => {
      fireEvent.click(body.querySelector<HTMLElement>('button[aria-label="Refresh"]')!);
    });
    expect(canopy.refresh).toHaveBeenCalled();
    expect(band()).toEqual(["waiting"]);
    expect(selectedRun(container)).toBe("asking");
  });

  it("never gives the all-clear beside a band holding a run that no longer needs the user", async () => {
    useFleetSnapshotStore.setState({
      snapshot: {
        runs: [run("working", { agentState: "working", since: NOW - 30_000 })],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    const read = (priority: number, at: number) => ({
      ...canopySnapshot,
      refreshedAt: at,
      cards: [{ ...stuckCard("working"), priority, attentionScore: priority }],
    });
    useCanopyStore.setState({ snapshot: read(84, NOW) });
    installElectron(read(84, NOW));
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const band = () =>
      [
        ...container.ownerDocument.querySelectorAll<HTMLElement>(
          "[aria-labelledby=canopy-needs-you-label] [data-canopy-card]"
        ),
      ].map((card) => card.id.replace("canopy-card-", ""));
    expect(band()).toEqual(["working"]);
    expect(selectedRun(container)).toBe("working");
    expect(summaryWords()).toContain("1 agent needs you");
    const list = container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!;
    fireEvent.pointerEnter(list);
    // Read again as going normally, while the pointer holds the band.
    act(() => useCanopyStore.setState({ snapshot: read(5, NOW + 10_000) }));
    expect(band()).toEqual(["working"]);
    // The count is live; the line says the band is behind rather than concluding.
    expect(summaryWords()).toBe("Not every agent is sorted yet");
    act(() =>
      useCanopyStore.setState({ snapshot: { ...read(5, NOW + 10_000), lastError: "Read failed" } })
    );
    expect(summaryWords()).toBe("Not every agent is sorted yet");
    act(() => useCanopyStore.setState({ snapshot: read(5, NOW + 10_000) }));
    fireEvent.pointerLeave(list);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(band()).toEqual([]);
    expect(selectedRun(container)).toBe("working");
    expect(summaryWords()).toBe("Nothing needs you");
    expect(bandWords()).toBe("No action needed");
  });

  it("keeps a run whose reading crosses the floor out of the band until the list may re-rank", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const doc = container.ownerDocument;
    const band = () =>
      [
        ...doc.querySelectorAll<HTMLElement>(
          "[aria-labelledby=canopy-needs-you-label] [data-canopy-card]"
        ),
      ].map((card) => card.id.replace("canopy-card-", ""));
    const sortNow = () =>
      Array.from(doc.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent === "Sort now"
      );
    const list = doc.querySelector<HTMLElement>("[role=listbox]")!;
    fireEvent.pointerEnter(list);
    // Read as needing the user, though not as an urgent ask.
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          refreshedAt: NOW + 10_000,
          cards: [{ ...stuckCard("working"), priority: 84, attentionScore: 84 }],
        },
      })
    );
    expect(band()).toEqual(["waiting", "asking"]);
    expect(summaryWords()).toBe("2 agents need you · Not every agent is sorted yet");
    expect(sortNow()).toBeDefined();
    fireEvent.pointerLeave(list);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(band()).toEqual(["waiting", "asking", "working"]);
    expect(summaryWords()).toBe("3 agents need you");
  });

  it("takes an ask that turns urgent into the band at once, while a crossing still waits", async () => {
    installElectron();
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const doc = container.ownerDocument;
    const band = () =>
      [
        ...doc.querySelectorAll<HTMLElement>(
          "[aria-labelledby=canopy-needs-you-label] [data-canopy-card]"
        ),
      ].map((card) => card.id.replace("canopy-card-", ""));
    fireEvent.pointerEnter(doc.querySelector<HTMLElement>("[role=listbox]")!);
    const land = (refreshedAt: number, card: CanopyCard) =>
      act(() =>
        useCanopyStore.setState({ snapshot: { ...canopySnapshot, refreshedAt, cards: [card] } })
      );
    land(NOW + 10_000, { ...stuckCard("working"), priority: 84, attentionScore: 84 });
    expect(band()).toEqual(["waiting", "asking"]);
    land(NOW + 20_000, stuckCard("working"));
    expect(band()).toEqual(["working", "waiting", "asking"]);
    expect(doc.body.textContent).toContain("3 agents need you");
  });

  it("takes an approval Daintree sees into the band at once, whatever an earlier reading said", async () => {
    const fleet = (agentState: "working" | "waiting") => ({
      snapshot: {
        runs: [
          run("late", {
            agentState,
            ...(agentState === "waiting" ? { waitingReason: "approval" as const } : {}),
            // Well after the reading below was taken.
            since: agentState === "waiting" ? NOW + 60_000 : NOW - 30_000,
          }),
        ],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    useFleetSnapshotStore.setState(fleet("working"));
    const calm = {
      ...canopySnapshot,
      cards: [{ ...stuckCard("late"), priority: 10, attentionScore: 10 }],
    };
    useCanopyStore.setState({ snapshot: calm });
    installElectron(calm);
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect(summaryWords()).toBe("Nothing needs you");
    fireEvent.pointerEnter(container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!);
    act(() => useFleetSnapshotStore.setState(fleet("waiting")));
    const band = container.ownerDocument.querySelector("[aria-labelledby=canopy-needs-you-label]");
    expect(band?.querySelector("#canopy-card-late")).not.toBeNull();
    expect(summaryWords()).toContain("1 agent needs you");
  });

  it('withholds "Nothing needs you" while a run that needs the user waits to join the band', async () => {
    useFleetSnapshotStore.setState({
      snapshot: {
        runs: [run("working", { agentState: "working", since: NOW - 30_000 })],
        changedAt: NOW,
        degraded: false,
        lastSuccessfulAt: NOW,
      },
    });
    const read = (priority: number) => ({
      ...canopySnapshot,
      refreshedAt: NOW + priority,
      cards: [{ ...stuckCard("working"), priority, attentionScore: priority }],
    });
    useCanopyStore.setState({ snapshot: read(5) });
    installElectron(read(5));
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect(summaryWords()).toBe("Nothing needs you");
    const list = container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!;
    fireEvent.pointerEnter(list);
    act(() => useCanopyStore.setState({ snapshot: read(84) }));
    expect(summaryWords()).toBe("Not every agent is sorted yet");
    expect(bandWords()).toBe("Not every agent is sorted yet");
    // Nor "nothing … that Canopy could read" while some screens can't be read.
    act(() => useCanopyStore.setState({ snapshot: { ...read(84), lastError: "Read failed" } }));
    expect(summaryWords()).toBe("Not every agent is sorted yet");
    fireEvent.pointerLeave(list);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(summaryWords()).toContain("1 agent needs you");
    expect(bandWords()).toBeNull();
  });

  it("shows every run at once while the cards it is owed are written, and places each as it lands", async () => {
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    expect(order()).toEqual(["waiting", "asking", "working"]);
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          // The question read as less pressing than it looked, and the working
          // agent clearly above it.
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
          ],
        },
      })
    );
    await frames();
    expect(order()).toEqual(["waiting", "working", "asking"]);
  });

  it("ends the reveal when the pointer comes into the list, and offers the order it holds back", async () => {
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const said: string[] = [];
    const unsubscribe = useAnnouncerStore.subscribe((state, before) => {
      if (state.polite && state.polite !== before.polite) said.push(state.polite.msg);
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const doc = container.ownerDocument;
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    const revealing = () => doc.querySelector("[data-canopy-list][data-revealing]") !== null;
    const sortNow = () =>
      Array.from(doc.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent === "Sort now"
      );
    expect(revealing()).toBe(true);
    fireEvent.pointerEnter(doc.querySelector<HTMLElement>("[role=listbox]")!);
    expect(revealing()).toBe(false);
    expect(sortNow()).toBeUndefined();
    const land = (refreshedAt: number, priority: number) =>
      act(() =>
        useCanopyStore.setState({
          snapshot: {
            ...owed,
            refreshedAt,
            // Far enough above the quiet question to pass it, were the list not held.
            cards: [
              { ...stuckCard("working"), priority, attentionScore: priority },
              quietQuestion("asking"),
            ],
          },
        })
      );
    land(NOW + 10_000, 84);
    await frames();
    expect(order()).toEqual(["waiting", "asking", "working"]);
    expect(sortNow()).toBeDefined();
    land(NOW + 20_000, 83);
    await frames();
    const offers = said.filter((msg) => msg.includes("Sort now"));
    unsubscribe();
    expect(offers).toHaveLength(1);

    fireEvent.click(sortNow()!);
    await frames();
    expect(order()).toEqual(["waiting", "working", "asking"]);
    expect(sortNow()).toBeUndefined();
  });

  it("ends the reveal when the user moves the selection, and holds the next score for the pause", async () => {
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const doc = container.ownerDocument;
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    const before = selectedRun(container);
    expect(doc.querySelector("[data-canopy-list][data-revealing]")).not.toBeNull();
    fireEvent.keyDown(searchInput(), { key: "ArrowDown" });
    expect(selectedRun(container)).not.toBe(before);
    expect(doc.querySelector("[data-canopy-list][data-revealing]")).toBeNull();
    // The user has just moved: the score waits for the pause, as always.
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...owed,
          refreshedAt: NOW + 10_000,
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
          ],
        },
      })
    );
    await frames();
    expect(order()).toEqual(["waiting", "asking", "working"]);
  });

  it("ends the reveal when ⌘↓ steps to the next agent from its terminal", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const doc = container.ownerDocument;
    const before = liveRun(container);
    expect(doc.querySelector("[data-canopy-list][data-revealing]")).not.toBeNull();
    terminalInput(container).focus();
    fireEvent.keyDown(terminalInput(container), { key: "ArrowDown", metaKey: true });
    expect(liveRun(container)).not.toBe(before);
    expect(doc.querySelector("[data-canopy-list][data-revealing]")).toBeNull();
  });

  it.each([
    ["typing in the search", () => fireEvent.input(searchInput(), { target: { value: "a" } })],
    [
      "scrolling the list",
      () => fireEvent.wheel(document.querySelector<HTMLElement>("[data-canopy-list]")!),
    ],
    [
      "pressing on the list's scrollbar",
      () => fireEvent.pointerDown(document.querySelector<HTMLElement>("[data-canopy-list]")!),
    ],
  ])("ends the reveal on %s", async (_, interact) => {
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const revealing = () =>
      container.ownerDocument.querySelector("[data-canopy-list][data-revealing]") !== null;
    expect(revealing()).toBe(true);
    act(() => interact());
    expect(revealing()).toBe(false);
  });

  it("keeps revealing when the list is scrolled for it, not by the user", async () => {
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const list = container.ownerDocument.querySelector<HTMLElement>("[data-canopy-list]")!;
    act(() => {
      fireEvent.scroll(list);
    });
    expect(list.hasAttribute("data-revealing")).toBe(true);
  });

  it("keeps an offered order on offer when an ask turns urgent, and says it once", async () => {
    installElectron();
    const said: string[] = [];
    const unsubscribe = useAnnouncerStore.subscribe((state, before) => {
      if (state.polite && state.polite !== before.polite) said.push(state.polite.msg);
    });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const doc = container.ownerDocument;
    const sortNow = () =>
      Array.from(doc.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent === "Sort now"
      );
    fireEvent.pointerEnter(doc.querySelector<HTMLElement>("[role=listbox]")!);
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          refreshedAt: NOW + 10_000,
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
          ],
        },
      })
    );
    await frames();
    expect(sortNow()).toBeDefined();
    sortNow()!.focus();
    // An urgent ask arrives: it is placed at once, and the held reorder stays held.
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          refreshedAt: NOW + 10_000,
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
            { ...stuckCard("waiting"), priority: 95, attentionScore: 95 },
          ],
        },
      })
    );
    await frames();
    unsubscribe();
    expect(sortNow()).toBeDefined();
    expect(doc.activeElement).toBe(sortNow());
    expect(said.filter((msg) => msg.includes("Sort now"))).toHaveLength(1);
  });

  it("stops revealing once the cards it was owed have landed, and holds still after", async () => {
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const revealing = () =>
      container.ownerDocument.querySelector("[data-canopy-list][data-revealing]") !== null;
    expect(revealing()).toBe(true);
    act(() => useCanopyStore.setState({ snapshot: canopySnapshot }));
    await frames();
    expect(revealing()).toBe(false);
    // Revealed: a score landing under the pointer waits, as always.
    fireEvent.pointerEnter(container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!);
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...canopySnapshot,
          refreshedAt: NOW + 20_000,
          // Far enough above the quiet question to pass it, were the list not held.
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
          ],
        },
      })
    );
    await frames();
    expect(cards(container).map((card) => card.id.replace("canopy-card-", ""))).toEqual([
      "waiting",
      "asking",
      "working",
    ]);
  });

  it("shows the runs main is still reading for the first time, and moves them as readings land", async () => {
    // The snapshot in hand is from before the open; main's answer says it is reading.
    installElectron({ ...canopySnapshot, busy: true });
    useCanopyStore.setState({ snapshot: { ...canopySnapshot, active: false } });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    expect(order()).toEqual(["waiting", "asking", "working"]);
    act(() =>
      useCanopyStore.setState({
        snapshot: { ...canopySnapshot, busy: true, cards: [stuckCard("working")] },
      })
    );
    await frames();
    expect(order()).toEqual(["working", "waiting", "asking"]);
  });

  it("holds still like always once the open's readings have had their time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const owed = { ...canopySnapshot, busy: true };
    installElectron(owed);
    useCanopyStore.setState({ snapshot: owed });
    const { container } = render(<CanopyView frame={frame} />);
    const order = () => cards(container).map((card) => card.id.replace("canopy-card-", ""));
    expect(order()).toEqual(["waiting", "asking", "working"]);
    act(() => {
      vi.advanceTimersByTime(CANOPY_REVEAL_MS);
    });
    // Over by the clock alone, before the pointer comes in.
    expect(container.ownerDocument.querySelector("[data-canopy-list][data-revealing]")).toBeNull();
    fireEvent.pointerEnter(container.ownerDocument.querySelector<HTMLElement>("[role=listbox]")!);
    act(() =>
      useCanopyStore.setState({
        snapshot: {
          ...owed,
          refreshedAt: NOW + 20_000,
          // Far enough above the quiet question to pass it, were the list not held.
          cards: [
            { ...stuckCard("working"), priority: 84, attentionScore: 84 },
            quietQuestion("asking"),
          ],
        },
      })
    );
    expect(order()).toEqual(["waiting", "asking", "working"]);
  });

  it("keeps the inbox's heading still while summaries are written, and says so in its footer", async () => {
    const reading = {
      ...canopySnapshot,
      cards: [{ ...stuckCard("working"), describing: true }],
      reader: { model: "Light", inFlight: 1, readMs: 9 },
    };
    installElectron(reading);
    useCanopyStore.setState({ snapshot: reading });
    const { container } = render(<CanopyView frame={frame} />);
    await frames();
    const heading = container.ownerDocument.querySelector("#canopy-inbox-label")!.parentElement!;
    expect(heading.textContent).not.toMatch(/Updating|Starting|retry/);
    const footer = container.ownerDocument.querySelector("[data-canopy-status]")!;
    expect(footer.textContent).toBe("Light model, on this computer9 ms a screen");
    // Under the list, in the same column, not over the pane beside it. The
    // column's edge handle sits out of flow, after it.
    const column = container.ownerDocument.querySelector("[data-canopy-list]")!.parentElement!;
    const handle = container.ownerDocument.querySelector("[data-testid=canopy-list-resize]");
    expect(handle?.parentElement).toBe(column);
    expect([...column.children].filter((child) => child !== handle).at(-1)).toBe(footer);
  });

  it("opens in the order it was left, or ranked before it shows when something was read meanwhile", async () => {
    installElectron();
    const first = render(<CanopyView frame={frame} />);
    await frames();
    const order = () => cards(document.body).map((card) => card.id.replace("canopy-card-", ""));
    expect(order()).toEqual(["waiting", "asking", "working"]);
    act(() => useCanopyStore.setState({ isOpen: false }));
    first.unmount();

    act(() => useCanopyStore.setState({ isOpen: true }));
    const second = render(<CanopyView frame={frame} />);
    await frames();
    expect(order()).toEqual(["waiting", "asking", "working"]);
    act(() => useCanopyStore.setState({ isOpen: false }));
    second.unmount();

    // Read while closed: the list opens in its new order, with no move to see.
    // The stuck agent turned urgent meanwhile, so it opens in the readers'
    // place for it, however near the approval above.
    act(() =>
      useCanopyStore.setState({
        snapshot: { ...canopySnapshot, refreshedAt: NOW + 10_000, cards: [stuckCard("working")] },
      })
    );
    act(() => useCanopyStore.setState({ isOpen: true }));
    render(<CanopyView frame={frame} />);
    expect(order()).toEqual(["working", "waiting", "asking"]);
  });
});
