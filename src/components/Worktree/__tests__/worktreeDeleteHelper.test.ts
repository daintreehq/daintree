import { beforeEach, describe, expect, it, vi } from "vitest";

const { buildResumeCommandMock } = vi.hoisted(() => ({
  buildResumeCommandMock:
    vi.fn<
      (agentId: string, sessionId: string, flags?: string[], base?: string) => string | undefined
    >(),
}));

const removePanelMock = vi.fn<(id: string) => void>();
const addPanelMock = vi.fn<(options: unknown) => Promise<string | null>>();

interface MockPanelState {
  panelIds: string[];
  panelsById: Record<string, unknown>;
  removePanel: typeof removePanelMock;
  addPanel: typeof addPanelMock;
}
let mockState: MockPanelState;

// The launch executable comes from this view's CLI detection, which these tests
// don't load: stand it in directly.
vi.mock("@/utils/agentLaunchCommand", () => ({
  resolveCurrentAgentLaunchBaseCommand: vi.fn(async () => undefined),
  getCurrentLaunchCliDetail: vi.fn(async () => undefined),
  resolveAgentLaunchBaseCommand: vi.fn((registryCommand: string) => registryCommand),
  rebaseToCurrentAgentLaunch: vi.fn(async (command: string) => command),
}));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: { getState: () => mockState },
}));

vi.mock("@shared/types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/types")>();
  return { ...actual, buildResumeCommand: buildResumeCommandMock };
});

vi.mock("@/utils/logger", () => ({
  logWarn: vi.fn(),
  logDebug: vi.fn(),
  logError: vi.fn(),
  logInfo: vi.fn(),
}));

import {
  captureWorktreeTerminalSnapshot,
  closeTerminalsForWorktree,
  restoreClosedTerminals,
  getLiveTerminalIdsForWorktree,
} from "@/components/Worktree/worktreeDeleteHelper";
import {
  rebaseToCurrentAgentLaunch,
  resolveCurrentAgentLaunchBaseCommand,
} from "@/utils/agentLaunchCommand";

const getInfoMock = vi.fn<(id: string) => Promise<{ hasPty: boolean }>>();
// `waitForTerminalsToClose` reads `window.electron.terminal.getInfo`; stub just
// that (node env has no window). vi.stubGlobal is typed, so no cast is needed.
vi.stubGlobal("window", { electron: { terminal: { getInfo: getInfoMock } } });

type SeedPanel = { id: string } & Record<string, unknown>;

function ptyPanel(overrides: SeedPanel): SeedPanel {
  return { kind: "terminal", worktreeId: "wt-1", location: "grid", ...overrides };
}

function seed(panels: SeedPanel[]): void {
  mockState.panelIds = panels.map((p) => p.id);
  mockState.panelsById = Object.fromEntries(panels.map((p) => [p.id, p]));
}

beforeEach(() => {
  removePanelMock.mockReset();
  addPanelMock.mockReset().mockResolvedValue("ok");
  buildResumeCommandMock.mockReset();
  vi.mocked(rebaseToCurrentAgentLaunch).mockClear();
  vi.mocked(resolveCurrentAgentLaunchBaseCommand).mockClear();
  // `waitForTerminalsToClose` treats a terminal as closed only once `getInfo`
  // rejects (the backend has fully forgotten it) — `hasPty: false` alone is
  // deliberately insufficient (the Windows cwd-lock window). Reject to simulate
  // a fully torn-down terminal so the wait loop resolves immediately.
  getInfoMock.mockReset().mockRejectedValue(new Error("terminal gone"));
  mockState = {
    panelIds: [],
    panelsById: {},
    removePanel: removePanelMock,
    addPanel: addPanelMock,
  };
});

describe("getLiveTerminalIdsForWorktree", () => {
  it("returns the worktree's live panels — excludes trash, other worktrees, and ephemeral PTYs", () => {
    seed([
      ptyPanel({ id: "keep" }),
      ptyPanel({ id: "other-wt", worktreeId: "wt-2" }),
      ptyPanel({ id: "trashed", location: "trash" }),
      ptyPanel({ id: "ephemeral", excludeFromPersistence: true }),
      // Non-PTY panels are still closed with the worktree (unchanged behavior);
      // only the rollback snapshot is terminal-only.
      { id: "browser", kind: "browser", worktreeId: "wt-1", location: "grid" },
    ]);
    expect(getLiveTerminalIdsForWorktree("wt-1")).toEqual(["keep", "browser"]);
  });
});

describe("captureWorktreeTerminalSnapshot", () => {
  it("snapshots each live PTY terminal's relaunch metadata without mutating anything", () => {
    seed([
      ptyPanel({ id: "plain", cwd: "/repo/wt", title: "bash" }),
      ptyPanel({
        id: "agent",
        cwd: "/repo/wt",
        title: "claude",
        titleMode: "pinned",
        launchAgentId: "claude",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--model", "opus"],
        agentModelId: "opus",
        agentPresetId: "preset-a",
        command: "claude",
        location: "dock",
      }),
      { id: "browser", kind: "browser", worktreeId: "wt-1", location: "grid" },
    ]);

    const snapshot = captureWorktreeTerminalSnapshot("wt-1");

    expect(removePanelMock).not.toHaveBeenCalled();
    // The browser panel is not a terminal — it is not snapshotted.
    expect(snapshot.map((s) => s.id)).toEqual(["plain", "agent"]);
    expect(snapshot[0]).toMatchObject({ id: "plain", cwd: "/repo/wt", location: "grid" });
    expect(snapshot[1]).toMatchObject({
      id: "agent",
      title: "claude",
      titleMode: "pinned",
      launchAgentId: "claude",
      agentSessionId: "sess-1",
      agentLaunchFlags: ["--model", "opus"],
      agentModelId: "opus",
      agentPresetId: "preset-a",
      command: "claude",
      location: "dock",
    });
  });
});

describe("closeTerminalsForWorktree", () => {
  it("hard-removes each of the worktree's live panels and waits for close", async () => {
    seed([
      ptyPanel({ id: "plain" }),
      ptyPanel({ id: "agent", launchAgentId: "claude" }),
      { id: "browser", kind: "browser", worktreeId: "wt-1", location: "grid" },
    ]);

    await closeTerminalsForWorktree("wt-1");

    expect(removePanelMock.mock.calls.map((c) => c[0])).toEqual(["plain", "agent", "browser"]);
    expect(getInfoMock).toHaveBeenCalled();
  });
});

describe("restoreClosedTerminals", () => {
  it("relaunches with a resume command for a resume-capable agent session", async () => {
    buildResumeCommandMock.mockReturnValue("claude --resume sess-1");
    vi.mocked(resolveCurrentAgentLaunchBaseCommand).mockResolvedValueOnce("/chosen/claude");

    await restoreClosedTerminals([
      {
        id: "agent",
        worktreeId: "wt-1",
        cwd: "/repo/wt",
        location: "grid",
        command: "claude",
        launchAgentId: "claude",
        agentLaunchFlags: ["--flag"],
        agentSessionId: "sess-1",
      },
    ]);

    // The executable a launch starts now, the chosen copy included (#16399).
    expect(resolveCurrentAgentLaunchBaseCommand).toHaveBeenCalledWith("claude");
    expect(buildResumeCommandMock).toHaveBeenCalledWith(
      "claude",
      "sess-1",
      ["--flag"],
      "/chosen/claude"
    );
    expect(addPanelMock).toHaveBeenCalledTimes(1);
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedId: "agent",
        kind: "terminal",
        worktreeId: "wt-1",
        cwd: "/repo/wt",
        command: "claude --resume sess-1",
        launchAgentId: "claude",
        bypassLimits: true,
        focusPolicy: "preserve",
      })
    );
  });

  // Starting over keeps the stored arguments but starts the copy a launch starts
  // now, which may have been chosen since the pane launched (#16399).
  it("starts the stored launch command with the copy a launch starts now", async () => {
    vi.mocked(rebaseToCurrentAgentLaunch).mockResolvedValueOnce("/chosen/claude --model opus");
    await restoreClosedTerminals([
      { id: "agent", location: "grid", command: "claude --model opus", launchAgentId: "claude" },
    ]);
    expect(rebaseToCurrentAgentLaunch).toHaveBeenCalledWith("claude --model opus", "claude");
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ command: "/chosen/claude --model opus" })
    );
  });

  it("replays a plain terminal's command untouched", async () => {
    await restoreClosedTerminals([{ id: "shell", location: "grid", command: "npm run dev" }]);
    expect(rebaseToCurrentAgentLaunch).not.toHaveBeenCalled();
    expect(addPanelMock).toHaveBeenCalledWith(expect.objectContaining({ command: "npm run dev" }));
  });

  it("falls back to the stored launch command when there is no session id", async () => {
    await restoreClosedTerminals([
      { id: "agent", location: "grid", command: "claude", launchAgentId: "claude" },
    ]);
    expect(buildResumeCommandMock).not.toHaveBeenCalled();
    expect(addPanelMock).toHaveBeenCalledWith(expect.objectContaining({ command: "claude" }));
  });

  it("falls back to the stored command when the agent has a session but no resume support", async () => {
    // buildResumeCommand returns undefined for agents without resume support.
    buildResumeCommandMock.mockReturnValue(undefined);
    await restoreClosedTerminals([
      {
        id: "agent",
        location: "grid",
        command: "codex",
        launchAgentId: "codex",
        agentSessionId: "sess-9",
      },
    ]);
    expect(buildResumeCommandMock).toHaveBeenCalledWith(
      "codex",
      "sess-9",
      // Reconciled from an empty snapshot: codex gains its screen-mode and
      // decorations tokens rather than replaying `undefined` verbatim.
      expect.arrayContaining(["-c", "tui.whimsy=false"]),
      undefined
    );
    expect(addPanelMock).toHaveBeenCalledWith(expect.objectContaining({ command: "codex" }));
  });

  it("brings a pane held for recovery back held, with its conversation folder (#12434)", async () => {
    seed([
      ptyPanel({
        id: "held",
        cwd: "/worktrees/task-a",
        conversationCwd: "/repo",
        command: "codex",
        launchAgentId: "codex",
        restoreRecovery: { reason: "sibling-owns-resume-latest-slot" },
      }),
    ]);
    const [snapshot] = captureWorktreeTerminalSnapshot("wt-1");

    await restoreClosedTerminals(snapshot ? [snapshot] : []);

    expect(buildResumeCommandMock).not.toHaveBeenCalled();
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedId: "held",
        cwd: "/worktrees/task-a",
        conversationCwd: "/repo",
        restoreRecovery: { reason: "sibling-owns-resume-latest-slot" },
      })
    );
  });

  // #18406: its listing then still reports it held and why, so the global Assistant can close it.
  it("brings a held pane back with how restore held it, and a launched one without", async () => {
    const restoreProvenance = { at: 5_000, disposition: "held" as const };
    seed([
      ptyPanel({
        id: "held",
        cwd: "/repo/wt",
        command: "codex",
        launchAgentId: "codex",
        restoreRecovery: { reason: "host-ended-uncleanly" },
        restoreProvenance,
      }),
      ptyPanel({
        id: "resumed",
        cwd: "/repo/wt",
        command: "codex",
        launchAgentId: "codex",
        restoreProvenance: { at: 5_000, disposition: "resume" },
      }),
    ]);

    await restoreClosedTerminals(captureWorktreeTerminalSnapshot("wt-1"));

    const added = addPanelMock.mock.calls.map(([options]) => options as Record<string, unknown>);
    expect(added.find((options) => options.requestedId === "held")).toMatchObject({
      restoreProvenance,
    });
    expect(added.find((options) => options.requestedId === "resumed")).not.toHaveProperty(
      "restoreProvenance"
    );
  });

  it("brings back what the run was first asked with the terminal (#14592)", async () => {
    const firstPrompt = { text: "Port the parser", via: "launch" as const, at: 1_000 };
    seed([
      ptyPanel({
        id: "agent",
        cwd: "/repo/wt",
        launchAgentId: "claude",
        command: "claude 'Port the parser'",
        firstPrompt,
      }),
    ]);
    const [snapshot] = captureWorktreeTerminalSnapshot("wt-1");

    await restoreClosedTerminals(snapshot ? [snapshot] : []);

    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestedId: "agent", firstPrompt })
    );
  });

  it("brings an agent back on the account it ran on (#18598)", async () => {
    const account = {
      agentAccountId: "personal",
      env: { CODEX_HOME: "/home/me/.codex-personal" },
    };
    seed([
      ptyPanel({
        id: "agent",
        launchAgentId: "codex",
        command: "codex",
        ...account,
      }),
    ]);

    await restoreClosedTerminals(captureWorktreeTerminalSnapshot("wt-1"));

    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestedId: "agent", ...account })
    );
  });

  it("brings a plugin recipe's agent back on the env that names its settings (#18546)", async () => {
    const env = { ACME_KEY: "${settings:apiKey}" };
    const settingsRecipe = { recipeId: "acme.provider", envNames: ["ACME_KEY"] };
    seed([
      ptyPanel({ id: "recipe", launchAgentId: "claude", command: "claude", env, settingsRecipe }),
      ptyPanel({ id: "step", command: "acme-server", env, settingsRecipe }),
      ptyPanel({ id: "shell", launchAgentId: "claude", env, settingsRecipe }),
    ]);

    await restoreClosedTerminals(captureWorktreeTerminalSnapshot("wt-1"));

    const launch = (id: string) =>
      addPanelMock.mock.calls
        .map(([options]) => options as { requestedId?: string })
        .find((options) => options.requestedId === id);
    expect(launch("recipe")).toMatchObject({ env, settingsRecipe });
    expect(launch("step")).toMatchObject({ env, settingsRecipe });
    // Still filed under its agent, so starting that again must find its env.
    expect(launch("shell")).toMatchObject({ launchAgentId: "claude", env, settingsRecipe });
  });

  // #15977: a rollback brings a scheduled run's pane back still the run's.
  it("brings back who started the terminal and the scheduled run it belongs to", async () => {
    const run = { scheduleId: "schedule-1", runId: "run-1" };
    seed([
      ptyPanel({
        id: "agent",
        cwd: "/repo/wt",
        launchAgentId: "claude",
        command: "claude",
        spawnedBy: "schedule",
        scheduledRun: run,
      }),
      ptyPanel({ id: "other", cwd: "/repo/wt", spawnedBy: "palette", scheduledRun: run }),
    ]);
    const snapshots = captureWorktreeTerminalSnapshot("wt-1");

    await restoreClosedTerminals(snapshots);

    const byId = new Map(
      addPanelMock.mock.calls.map(([options]) => {
        const launched = options as { requestedId?: string; scheduledRun?: unknown };
        return [launched.requestedId, launched] as const;
      })
    );
    expect(byId.get("agent")).toMatchObject({ spawnedBy: "schedule", scheduledRun: run });
    expect(byId.get("other")).toMatchObject({ spawnedBy: "palette" });
    expect(byId.get("other")?.scheduledRun).toBeUndefined();
  });

  it("relaunches a plain terminal with its stored command and never builds a resume command", async () => {
    await restoreClosedTerminals([{ id: "plain", location: "grid", command: undefined }]);
    expect(buildResumeCommandMock).not.toHaveBeenCalled();
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestedId: "plain", command: undefined })
    );
  });

  it("is best-effort: a failed relaunch does not abort the rest", async () => {
    addPanelMock.mockRejectedValueOnce(new Error("spawn failed")).mockResolvedValue("ok");
    await expect(
      restoreClosedTerminals([
        { id: "a", location: "grid" },
        { id: "b", location: "grid" },
      ])
    ).resolves.toBeUndefined();
    expect(addPanelMock).toHaveBeenCalledTimes(2);
  });
});
