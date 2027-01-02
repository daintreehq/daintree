// @vitest-environment jsdom
/**
 * A saved preset that isn't found while its inventory is still loading is
 * waited for, never cleared or launched without (#15025).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { AgentPreset } from "@shared/config/agentRegistry";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";
import type { AgentSettings, AgentSettingsEntry } from "@shared/types";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";

interface PanelOptions {
  agentPresetId?: string;
  title?: string;
  agentModelId?: string;
  env?: Record<string, string>;
  worktreeId?: string;
  cwd?: string;
}
interface NotifyPayload {
  type?: string;
  action?: {
    label: string;
    actionId?: string;
    actionArgs?: Record<string, unknown>;
    onClick: () => void;
  };
}

const addPanel = vi.fn<(options: PanelOptions) => Promise<string | null>>();
const notify = vi.fn<(payload: NotifyPayload) => void>();
const updateAgent = vi.fn<(...args: unknown[]) => void>();
const updateWorktreePreset = vi.fn<(...args: unknown[]) => void>();

vi.mock("@/store/panelStore", () => {
  const state = { addPanel: (options: PanelOptions) => addPanel(options), panelsById: {} };
  const usePanelStore = Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
    getState: () => state,
  });
  return { usePanelStore };
});

vi.mock("../useWorktreeStore", () => ({
  useWorktreeStoreApi: () => ({
    getState: () => ({ worktrees: new Map(), isInitialized: false }),
  }),
}));

vi.mock("@/store/worktreeStore", () => ({
  useWorktreeSelectionStore: (selector: (s: unknown) => unknown) =>
    selector({ activeWorktreeId: "wt-1", deletedWorktrees: new Set() }),
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: (selector: (s: unknown) => unknown) =>
    selector({ currentProject: { id: "proj-1", path: "/repo" } }),
}));

vi.mock("@/store/scratchStore", () => ({
  useScratchStore: (selector: (s: unknown) => unknown) => selector({ currentScratch: null }),
}));

vi.mock("@/hooks/app/useHomeDir", () => ({ useHomeDir: () => ({ homeDir: "/home/u" }) }));

vi.mock("@/store/cliAvailabilityStore", () => {
  const state = {
    availability: {},
    details: {},
    isLoading: false,
    isRefreshing: false,
    initialize: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
  };
  return {
    useCliAvailabilityStore: Object.assign(
      (selector: (s: typeof state) => unknown) => selector(state),
      { getState: () => state }
    ),
  };
});

vi.mock("@/store/agentSettingsStore", async () => {
  const { create } = await import("zustand");
  const useAgentSettingsStore = create(() => ({
    settings: null as AgentSettings | null,
    isInitialized: true,
    initialize: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    updateAgent: (...args: unknown[]) => updateAgent(...args),
    updateWorktreePreset: (...args: unknown[]) => updateWorktreePreset(...args),
  }));
  return { useAgentSettingsStore };
});

vi.mock("@/utils/agentLaunchCommand", () => ({
  getCurrentLaunchCliDetail: vi.fn().mockResolvedValue(undefined),
  resolveAgentLaunchBaseCommand: (command: string) => command,
}));

vi.mock("@/lib/notify", () => ({ notify: (payload: NotifyPayload) => notify(payload) }));

const dispatch = vi.fn<(...args: unknown[]) => Promise<void>>();
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch } }));

vi.mock("@/clients", () => ({
  systemClient: { onWake: vi.fn(() => () => {}), getTmpDir: vi.fn().mockResolvedValue("/tmp") },
  terminalClient: { getHostAgentLimit: vi.fn() },
}));

vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
}));

const { useAgentLauncher } = await import("../useAgentLauncher");
const { useAgentSettingsStore } = await import("@/store/agentSettingsStore");

const TEAM: AgentPreset = { id: "team", name: "Team", env: { WHO: "team" } };
const MINE: AgentPreset = { id: "mine", name: "Mine", env: { WHO: "mine" } };
const OPUS: AgentPreset = { id: "ccr-opus", name: "CCR: Opus", env: { WHO: "ccr" } };

function saveChoices(entry: AgentSettingsEntry): void {
  const settings: AgentSettings = { agents: { claude: entry } };
  useAgentSettingsStore.setState({ settings });
}

function launchedPresetIds(): Array<string | undefined> {
  return addPanel.mock.calls.map(([options]) => options.agentPresetId);
}

describe("useAgentLauncher — a saved preset whose inventory hasn't loaded (#15025)", () => {
  beforeEach(() => {
    addPanel.mockReset().mockResolvedValue(null);
    notify.mockReset();
    updateAgent.mockReset();
    updateWorktreePreset.mockReset();
    Reflect.set(window, "electron", {});
    useCcrPresetsStore.setState({ ccrPresetsByAgent: {}, isInitialized: true });
    useProjectPresetsStore.setState({ presetsByAgent: {}, hydratedProjectId: null });
    saveChoices({ presetId: "mine", customPresets: [MINE], worktreePresets: { "wt-1": "team" } });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.set(window, "electron", undefined);
  });

  it("waits for the project's presets and launches the worktree's pick, clearing nothing", async () => {
    addPanel.mockResolvedValue("terminal-1");
    const onDecline = vi.fn();
    const { result } = renderHook(() => useAgentLauncher());

    let launch: Promise<unknown> = Promise.resolve();
    await act(async () => {
      launch = result.current.launchAgent("claude", { force: true, onDecline });
      await Promise.resolve();
    });
    expect(addPanel).not.toHaveBeenCalled();

    let launched: unknown;
    await act(async () => {
      useProjectPresetsStore.getState().setPresetsByAgent("proj-1", { claude: [TEAM] });
      launched = await launch;
    });

    expect(launched).toMatchObject({ terminalId: "terminal-1", worktreeId: "wt-1" });
    expect(onDecline).not.toHaveBeenCalled();
    expect(launchedPresetIds()).toEqual(["team"]);
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({ env: { WHO: "team" } });
    expect(updateWorktreePreset).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("holds an assistant's launch to the preset it names, leaving the workers' default (#18600)", async () => {
    addPanel.mockResolvedValue("terminal-1");
    saveChoices({ presetId: "gone", customPresets: [MINE] });
    useProjectPresetsStore.getState().setPresetsByAgent("proj-1", {});
    const onDecline = vi.fn();
    const { result } = renderHook(() => useAgentLauncher());
    const launch = (presetId: string) =>
      act(async () => {
        await result.current.launchAgent("claude", {
          force: true,
          presetId,
          env: { DAINTREE_MCP_TOKEN: "session" },
          onDecline,
        });
      });

    await launch("another-gone");
    await launch("gone");
    expect(onDecline).toHaveBeenCalledTimes(2);
    expect(onDecline).toHaveBeenCalledWith(expect.objectContaining({ reason: "spawn-failed" }));
    expect(addPanel).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();

    await launch("mine");
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({
      agentPresetId: "mine",
      agentPresetSource: "custom",
    });
  });

  it("refuses, clearing nothing, when the agent's plugin unloads during the wait (#18545)", async () => {
    registerPluginAgents("acme.plugin", [
      {
        id: "acme-agent",
        name: "Acme",
        command: "acme",
        color: "#3366ff",
        iconId: "terminal",
        presets: [{ id: "fast", name: "Fast" }],
      },
    ]);
    useAgentSettingsStore.setState({
      settings: {
        agents: {
          "acme-agent": {
            presetId: "fast",
            worktreePresets: { "wt-1": "team" },
          },
        },
      },
    });
    const { result } = renderHook(() => useAgentLauncher());

    let launch: Promise<unknown> = Promise.resolve();
    await act(async () => {
      launch = result.current.launchAgent("acme-agent", { force: true });
      await Promise.resolve();
    });
    await act(async () => {
      clearPluginAgentRegistryForTests();
      useProjectPresetsStore.getState().setPresetsByAgent("proj-1", {});
      // As for an id that was never registered.
      await expect(launch).rejects.toThrow("Unknown agent ID 'acme-agent'");
    });

    expect(addPanel).not.toHaveBeenCalled();
    expect(updateWorktreePreset).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("takes the command and the preset from one registration when the plugin updates during the wait (#18545)", async () => {
    const register = (command: string, model: string) =>
      registerPluginAgents("acme.plugin", [
        {
          id: "acme-agent",
          name: "Acme",
          command,
          color: "#3366ff",
          iconId: "terminal",
          presets: [{ id: "fast", name: "Fast", env: { MODEL: model }, args: ["--model", model] }],
        },
      ]);
    register("acme-old", "old");
    useAgentSettingsStore.setState({
      settings: {
        agents: { "acme-agent": { presetId: "fast", worktreePresets: { "wt-1": "team" } } },
      },
    });
    const { result } = renderHook(() => useAgentLauncher());
    try {
      let launch: Promise<unknown> = Promise.resolve();
      await act(async () => {
        launch = result.current.launchAgent("acme-agent", { force: true });
        await Promise.resolve();
      });
      await act(async () => {
        register("acme-new", "new");
        useProjectPresetsStore.getState().setPresetsByAgent("proj-1", {});
        await launch;
      });
      expect(addPanel.mock.calls[0]?.[0]).toMatchObject({
        env: { MODEL: "new" },
        command: "acme-new --model 'new'",
        agentLaunchFlags: ["--model", "new"],
      });
    } finally {
      clearPluginAgentRegistryForTests();
    }
  });

  it("refuses, and says so, when the presets never load", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onDecline = vi.fn();
    const { result } = renderHook(() => useAgentLauncher());

    let launched: unknown = "pending";
    await act(async () => {
      const launch = result.current.launchAgent("claude", { force: true, onDecline });
      await vi.advanceTimersByTimeAsync(3_000);
      launched = await launch;
    });

    expect(launched).toBeNull();
    expect(onDecline).toHaveBeenCalledExactlyOnceWith({
      reason: "presets-loading",
      panelLimit: null,
    });
    expect(addPanel).not.toHaveBeenCalled();
    expect(updateWorktreePreset).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
    // The way out is the agent's own preset, to wait on or swap.
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      type: "error",
      action: {
        actionId: "app.settings.openTab",
        actionArgs: { tab: "agents", subtab: "claude", sectionId: "agents-presets" },
      },
    });
    notify.mock.calls[0]?.[0]?.action?.onClick();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      notify.mock.calls[0]?.[0]?.action?.actionArgs,
      { source: "user" }
    );
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("tells the user even when a caller owns the launch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onDecline = vi.fn();
    const { result } = renderHook(() => useAgentLauncher());

    await act(async () => {
      const launch = result.current.launchAgent("claude", {
        force: true,
        onDecline,
        prompt: "fix the build",
        requestedId: "job-1",
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await launch;
    });

    expect(onDecline).toHaveBeenCalledExactlyOnceWith({
      reason: "presets-loading",
      panelLimit: null,
    });
    expect(notify).toHaveBeenCalledOnce();
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("goes quiet when the launcher unmounts during the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onDecline = vi.fn();
    const { result, unmount } = renderHook(() => useAgentLauncher());

    let launch: Promise<unknown> = Promise.resolve();
    await act(async () => {
      launch = result.current.launchAgent("claude", { force: true, onDecline });
      await Promise.resolve();
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
      await launch;
    });

    expect(onDecline).toHaveBeenCalledExactlyOnceWith({ reason: "unavailable", panelLimit: null });
    expect(notify).not.toHaveBeenCalled();
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("waits for the CCR routes and launches a saved route once they arrive", async () => {
    useCcrPresetsStore.setState({ ccrPresetsByAgent: {}, isInitialized: false });
    useProjectPresetsStore.getState().setPresetsByAgent("proj-1", {});
    saveChoices({ presetId: "ccr-opus" });
    const { result } = renderHook(() => useAgentLauncher());

    let launch: Promise<unknown> = Promise.resolve();
    await act(async () => {
      launch = result.current.launchAgent("claude", { force: true });
      await Promise.resolve();
    });
    expect(addPanel).not.toHaveBeenCalled();

    await act(async () => {
      useCcrPresetsStore.getState().setCcrPresets("claude", [OPUS]);
      await launch;
    });

    expect(launchedPresetIds()).toEqual(["ccr-opus"]);
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({ env: { WHO: "ccr" } });
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("waits for CCR routes only for a CCR id, so a deleted custom pick is still cleaned up", async () => {
    useCcrPresetsStore.setState({ ccrPresetsByAgent: {}, isInitialized: false });
    useProjectPresetsStore.getState().setPresetsByAgent("proj-1", {});
    saveChoices({
      presetId: "mine",
      customPresets: [MINE],
      worktreePresets: { "wt-1": "user-gone" },
    });
    const { result } = renderHook(() => useAgentLauncher());

    await act(async () => {
      await result.current.launchAgent("claude", { force: true });
    });

    expect(updateWorktreePreset).toHaveBeenCalledExactlyOnceWith("claude", "wt-1", undefined);
    expect(launchedPresetIds()).toEqual(["mine"]);
  });

  it("still clears a pick that is really gone once the presets have loaded", async () => {
    useProjectPresetsStore.getState().setPresetsByAgent("proj-1", { claude: [] });
    const { result } = renderHook(() => useAgentLauncher());

    await act(async () => {
      await result.current.launchAgent("claude", { force: true });
    });

    expect(updateWorktreePreset).toHaveBeenCalledExactlyOnceWith("claude", "wt-1", undefined);
    expect(launchedPresetIds()).toEqual(["mine"]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("doesn't wait for a launch that asks for no preset", async () => {
    const { result } = renderHook(() => useAgentLauncher());

    await act(async () => {
      await result.current.launchAgent("claude", { force: true, presetId: null });
    });

    expect(launchedPresetIds()).toEqual([undefined]);
    expect(updateWorktreePreset).not.toHaveBeenCalled();
  });
});

const { presetLaunchContent, resolvePresetLaunchParts } =
  await import("@shared/utils/agentPresetLaunchConsent");
const approvals = await import("@/services/plugin/pluginPresetLaunchApprovals");

describe("useAgentLauncher — a plugin launch on an approved preset (#16324)", () => {
  const BACKUP: AgentPreset = { id: "backup", name: "Backup", env: { WHO: "backup" } };
  const CHAINED: AgentPreset = { ...MINE, fallbacks: ["backup"] };
  const approvalFor = (custom: AgentPreset[], project?: AgentPreset[]) => {
    const parts = resolvePresetLaunchParts("claude", "mine", custom, undefined, project)!;
    return {
      agentId: "claude",
      presetId: "mine",
      source: parts.source,
      content: parts.content,
      fallbacks: parts.fallbacks,
    };
  };

  beforeEach(() => {
    addPanel.mockReset().mockResolvedValue("terminal-1");
    approvals._resetApprovedPresetLaunchesForTests();
    Reflect.set(window, "electron", {});
    useCcrPresetsStore.setState({ ccrPresetsByAgent: {}, isInitialized: true });
    useProjectPresetsStore.getState().setPresetsByAgent("proj-1", {});
  });

  afterEach(() => {
    Reflect.set(window, "electron", undefined);
  });

  async function launchApproved(approval: ReturnType<typeof approvalFor>) {
    const { result } = renderHook(() => useAgentLauncher());
    let outcome: Promise<unknown> = Promise.resolve();
    await act(async () => {
      outcome = result.current.launchAgent("claude", {
        force: true,
        presetId: "mine",
        approvedPluginPreset: approval,
      });
      await outcome.catch(() => {});
    });
    return outcome;
  }

  it("launches when the preset is exactly what was approved, and holds its hops to it", async () => {
    const approval = approvalFor([CHAINED, BACKUP]);
    saveChoices({ customPresets: [CHAINED, BACKUP] });
    await expect(launchApproved(approval)).resolves.toMatchObject({ terminalId: "terminal-1" });
    expect(launchedPresetIds()).toEqual(["mine"]);
    const backupContent = approval.fallbacks[0]![1];
    expect(approvals.fallbackHopApproved("terminal-1", "backup", backupContent)).toBe(true);
    expect(
      approvals.fallbackHopApproved(
        "terminal-1",
        "backup",
        presetLaunchContent({ ...BACKUP, dangerousMode: "on" })
      )
    ).toBe(false);
  });

  it("refuses, launching nothing, when the preset changed after it was approved", async () => {
    const approval = approvalFor([MINE]);
    saveChoices({ customPresets: [{ ...MINE, env: { WHO: "someone else" } }] });
    await expect(launchApproved(approval)).rejects.toThrow(/isn't the one that was approved/);
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("refuses when only a fallback changed after it was approved", async () => {
    const approval = approvalFor([CHAINED, BACKUP]);
    saveChoices({ customPresets: [CHAINED, { ...BACKUP, dangerousMode: "on" }] });
    await expect(launchApproved(approval)).rejects.toThrow(/isn't the one that was approved/);
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("refuses the same content from a different source than the one approved", async () => {
    const approval = approvalFor([MINE]);
    saveChoices({ customPresets: [] });
    useProjectPresetsStore.getState().setPresetsByAgent("proj-1", { claude: [MINE] });
    await expect(launchApproved(approval)).rejects.toThrow(/isn't the one that was approved/);
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("refuses rather than launching without the preset when it is gone", async () => {
    const approval = approvalFor([MINE]);
    saveChoices({ customPresets: [] });
    await expect(launchApproved(approval)).rejects.toThrow(/isn't the one that was approved/);
    expect(addPanel).not.toHaveBeenCalled();
  });
});

describe("useAgentLauncher — a model only the runtime catalog lists (#16783)", () => {
  const getResolvedModelList = vi.fn<(agentId: string) => Promise<unknown>>();

  beforeEach(() => {
    addPanel.mockReset().mockResolvedValue("terminal-1");
    getResolvedModelList.mockReset().mockResolvedValue({
      agentId: "codex",
      models: [{ id: "gpt-5.5", name: "GPT-5.5 (Codex)", shortLabel: "GPT-5.5" }],
      contextWindow: null,
      source: "remote",
    });
    Reflect.set(window, "electron", { agentCapabilities: { getResolvedModelList } });
    useCcrPresetsStore.setState({ ccrPresetsByAgent: {}, isInitialized: true });
    useProjectPresetsStore.setState({ presetsByAgent: {}, hydratedProjectId: null });
    useAgentSettingsStore.setState({ settings: { agents: {} } });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.set(window, "electron", undefined);
  });

  it("titles the pane with the model the host's catalog names", async () => {
    const { result } = renderHook(() => useAgentLauncher());

    await act(async () => {
      await result.current.launchAgent("codex", { force: true, modelId: "gpt-5.5" });
    });

    expect(getResolvedModelList).toHaveBeenCalledWith("codex");
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({
      title: "Codex (GPT-5.5)",
      agentModelId: "gpt-5.5",
    });
  });

  it("goes quiet when the launcher unmounts while the catalog is read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answer: (value: unknown) => void = () => {};
    let started: () => void = () => {};
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    getResolvedModelList.mockImplementation(() => {
      started();
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    const onDecline = vi.fn();
    const { result, unmount } = renderHook(() => useAgentLauncher());

    let launch: Promise<unknown> = Promise.resolve();
    await act(async () => {
      launch = result.current.launchAgent("codex", { force: true, modelId: "gpt-5.5", onDecline });
      await readStarted;
    });
    unmount();
    await act(async () => {
      answer(null);
      await launch;
    });

    expect(onDecline).toHaveBeenCalledExactlyOnceWith({ reason: "unavailable", panelLimit: null });
    expect(addPanel).not.toHaveBeenCalled();
  });
});
