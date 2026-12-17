import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CliAvailability } from "@shared/types";
import { HUB_STARTED_ASSISTANT_GREETING } from "@shared/config/helpAssistantGreeting";

const {
  mockDispatch,
  mockGetContext,
  mockNotify,
  mockGetAgentPrefsState,
  mockGetCliAvailabilityState,
  mockGetAgentSettingsState,
  mockGetProjectState,
  mockGetScratchState,
  mockLogError,
  mockRemovePanel,
  mockRequestTour,
  panelsById,
  controllers,
} = vi.hoisted(() => ({
  mockDispatch: vi.fn().mockResolvedValue({ ok: true }),
  mockGetContext: vi.fn(() => ({})),
  mockNotify: vi.fn().mockReturnValue(""),
  mockGetAgentPrefsState: vi.fn(),
  mockGetCliAvailabilityState: vi.fn(),
  mockGetAgentSettingsState: vi.fn(),
  mockGetProjectState: vi.fn(),
  mockGetScratchState: vi.fn(),
  mockLogError: vi.fn(),
  mockRemovePanel: vi.fn(),
  mockRequestTour: vi.fn(),
  panelsById: {} as Record<string, unknown>,
  controllers: new Map<
    number,
    {
      launchWhenReady: ReturnType<typeof vi.fn>;
      getSnapshot: () => { phase: string };
      subscribe: (listener: () => void) => () => void;
      phase: string;
      listeners: Set<() => void>;
    }
  >(),
}));

const { mockViewCached } = vi.hoisted(() => ({ mockViewCached: vi.fn(() => false) }));
vi.mock("@/lib/viewCacheState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/viewCacheState")>()),
  isProjectViewCached: () => mockViewCached(),
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: mockDispatch, getContext: mockGetContext },
}));

vi.mock("@/lib/notify", () => ({
  notify: (...args: unknown[]) => mockNotify(...args),
}));

vi.mock("@/store/agentPreferencesStore", () => ({
  useAgentPreferencesStore: { getState: () => mockGetAgentPrefsState() },
}));

vi.mock("@/store/cliAvailabilityStore", () => ({
  useCliAvailabilityStore: { getState: () => mockGetCliAvailabilityState() },
}));

vi.mock("@/store/agentSettingsStore", () => ({
  useAgentSettingsStore: { getState: () => mockGetAgentSettingsState() },
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: { getState: () => mockGetProjectState() },
}));

// The launch path tears its own PTY down when the lane it was minted for is
// closed mid-flight (#12108); the real panel store is far too heavy for this
// node-environment suite, and only `removePanel` is reached.
vi.mock("@/store/panelStore", () => ({
  usePanelStore: { getState: () => ({ panelsById, removePanel: mockRemovePanel }) },
}));

// Leaf-path mock, mirroring the projectStore one — the action reads the scratch
// pointer as its workspace fallback (#11068).
vi.mock("@/store/scratchStore", () => ({
  useScratchStore: { getState: () => mockGetScratchState() },
}));

vi.mock("@/utils/logger", () => ({
  logError: (...args: unknown[]) => mockLogError(...args),
}));

vi.mock("@/lib/sidebarToggle", () => ({
  suppressSidebarResizes: vi.fn(),
}));

vi.mock("@/components/Tour/tourRequests", () => ({ requestTour: mockRequestTour }));

vi.mock("@/controllers/helpSessionControllerRegistry", () => ({
  acquireHelpSessionController: (slot: number) => {
    let controller = controllers.get(slot);
    if (!controller) {
      const listeners = new Set<() => void>();
      const created = {
        launchWhenReady: vi.fn(),
        phase: "idle",
        listeners,
        getSnapshot: () => ({ phase: created.phase }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      controller = created;
      controllers.set(slot, controller);
    }
    return controller;
  },
}));

import { registerHelpActions } from "../helpActions";
import "../helpActions.impl";
import {
  markHelpPanelRuntimeMounted,
  onHelpPanelRuntimeRequested,
  resetHelpPanelRuntimeGateForTests,
} from "@/lib/helpPanelRuntimeGate";
import { useHelpPanelStore } from "@/store/helpPanelStore";
import { useGlobalAssistantReplaceConfirmStore } from "@/store/globalAssistantReplaceConfirmStore";
import { useGlobalAssistantResumeConfirmStore } from "@/store/globalAssistantResumeConfirmStore";
import { useKeptConversationsDialogStore } from "@/store/keptConversationsDialogStore";
import { usePluginRuntimeStore } from "@/store/pluginRuntimeStore";
import { claimedHelpLaneKeys } from "@/lib/helpLaneClaims";
import { ASSISTANT_SLOTS } from "@shared/config/assistantSlots";
import { usePaletteStore } from "@/store/paletteStore";
import {
  _resetTerminalInputGateForTesting,
  setLeaseInputBlock,
} from "@/services/terminal/inputGate";
import { makePluginTourId } from "@shared/utils/tourIds";
import type { ActionCallbacks, ActionRegistry } from "../../actionTypes";
import type { ActionContext } from "@shared/types/actions";
import type { AnyActionDefinition } from "../../actionTypes";

const stubCtx: ActionContext = {};

function allAvailability(override?: Partial<CliAvailability>): CliAvailability {
  return {
    claude: "ready",
    gemini: "ready",
    codex: "ready",
    opencode: "ready",
    ...override,
  } as CliAvailability;
}

function extractHelpLaunchAgent(): AnyActionDefinition {
  const registry = new Map<string, () => AnyActionDefinition>();
  const callbacks = { onOpenShortcuts: vi.fn() } as unknown as ActionCallbacks;
  registerHelpActions(registry as unknown as ActionRegistry, callbacks);
  const factory = registry.get("help.launchAgent");
  if (!factory) throw new Error("help.launchAgent not registered");
  return factory();
}

describe("help.launchAgent", () => {
  let action: AnyActionDefinition;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations; several tests swap these in.
    mockDispatch.mockReset().mockResolvedValue({ ok: true });
    mockGetContext.mockReset().mockImplementation(() => ({}));
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: undefined });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability(),
      isInitialized: true,
    });
    mockGetAgentSettingsState.mockReturnValue({
      settings: { agents: {} },
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        electron: {
          help: {
            getFolderPath: vi.fn(),
            provisionSession: vi.fn().mockResolvedValue({
              sessionId: "sess-default",
              sessionPath: "/mock/help",
              token: "tok-default",
              tier: "core",
              mcpUrl: null,
              windowId: 1,
            }),
            revokeSession: vi.fn().mockResolvedValue(undefined),
            markTerminal: vi.fn().mockResolvedValue(undefined),
          },
          helpAssistant: {
            getSettings: vi.fn().mockResolvedValue({ modelIds: {}, customArgs: "" }),
          },
          agentCapabilities: {
            getResolvedModelList: vi.fn().mockResolvedValue(null),
          },
          // No installed version reported: the assistant version gate lets the
          // launch through, as it does for a CLI it can't probe.
          system: {
            getAgentVersion: vi.fn().mockResolvedValue(null),
          },
        },
      },
      writable: true,
      configurable: true,
    });
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-default", path: "/repo" },
      isBootstrapped: true,
    });
    mockGetScratchState.mockReturnValue({ currentScratch: null });
    resetHelpPanelRuntimeGateForTests();
    markHelpPanelRuntimeMounted();
    // A successful launch binds a lane, and a bound lane changes where the next
    // launch goes (#13192) — every test starts from one empty tab.
    useHelpPanelStore.setState(useHelpPanelStore.getInitialState(), true);
    action = extractHelpLaunchAgent();
  });

  it("takes any lane a project can hold as its slot, and refuses one past the ceiling", () => {
    const schema = action.argsSchema!;
    for (const slot of ASSISTANT_SLOTS) {
      expect(schema.safeParse({ slot }).success).toBe(true);
    }
    expect(schema.safeParse({ slot: ASSISTANT_SLOTS.length }).success).toBe(false);
    expect(schema.safeParse({ slot: -1 }).success).toBe(false);
  });

  it("asks for the assistant panel and binds nothing until it has mounted", async () => {
    // HelpPanel mounts lazily; its lane runtimes hold the session listeners,
    // which don't replay — so the session must not be provisioned before them.
    resetHelpPanelRuntimeGateForTests();
    const requested = vi.fn();
    onHelpPanelRuntimeRequested(requested);
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );

    const run = action.run(undefined, stubCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requested).toHaveBeenCalledTimes(1);
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();

    markHelpPanelRuntimeMounted();
    await run;

    expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);
    expect(mockDispatch).toHaveBeenCalledWith("agent.launch", expect.anything(), expect.anything());
  });

  it("still launches if the assistant panel never mounts", async () => {
    vi.useFakeTimers();
    try {
      resetHelpPanelRuntimeGateForTests();
      (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
        "/mock/help"
      );
      const run = action.run(undefined, stubCtx);
      await vi.advanceTimersByTimeAsync(5000);
      await run;
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispatches agent.launch with first available agent when no default set", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: undefined });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability(),
      isInitialized: true,
    });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.getFolderPath).toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "claude", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("launches with the CLI default model and custom args", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    (window.electron.helpAssistant.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      modelIds: {},
      customArgs: "--verbose",
    });

    await action.run({ agentId: "codex" }, stubCtx);

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({
        agentId: "codex",
        agentLaunchFlags: ["--verbose"],
      }),
      { source: "user" }
    );
  });

  describe("assistant version gate (#16814)", () => {
    const agyVersion = (installedVersion: string) =>
      vi.mocked(window.electron.system.getAgentVersion).mockResolvedValue({
        agentId: "antigravity",
        installedVersion,
        latestVersion: null,
        updateAvailable: false,
        lastChecked: null,
      });

    beforeEach(() => {
      vi.mocked(window.electron.help.getFolderPath).mockResolvedValue("/mock/help");
      mockGetCliAvailabilityState.mockReturnValue({
        availability: allAvailability({ antigravity: "ready" }),
        isInitialized: true,
      });
    });

    it("refuses an Antigravity CLI older than the assistant needs before minting a session", async () => {
      agyVersion("1.4.12");

      await action.run({ agentId: "antigravity" }, stubCtx);

      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          message: expect.stringMatching(/Antigravity.*1\.4\.12.*1\.5\.5/),
        })
      );
      // Refused before any lane was claimed.
      expect(claimedHelpLaneKeys.size).toBe(0);
    });

    it("passes over a kept Antigravity lane whose CLI is now too old, before claiming it", async () => {
      // The conversation was kept across a restart; agy was downgraded since.
      Object.assign(window.electron.help, {
        listPendingHibernationSlots: vi.fn().mockResolvedValue([0]),
        peekPendingHibernation: vi.fn(async () => ({
          agentId: "antigravity",
          agentSessionId: "s",
          cwd: "/repo",
        })),
      });
      vi.mocked(window.electron.system.getAgentVersion).mockImplementation(async (agentId) => ({
        agentId,
        installedVersion: agentId === "antigravity" ? "1.4.12" : null,
        latestVersion: null,
        updateAvailable: false,
        lastChecked: null,
      }));

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 0 })
      );
    });

    it("refuses a too-old agent a live sibling lane would hand an unnamed launch", async () => {
      agyVersion("1.4.12");
      useHelpPanelStore.getState().ensureSlot(1);
      useHelpPanelStore.getState().setTerminal(1, "term-sibling", "antigravity", "sess-sibling");
      mockGetCliAvailabilityState.mockReturnValue({
        availability: allAvailability({ antigravity: "ready" }),
        isInitialized: false,
      });

      await action.run({ slot: 0 }, stubCtx);

      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", message: expect.stringContaining("1.5.5") })
      );
      expect(claimedHelpLaneKeys.size).toBe(0);
    });

    it("gates the Claude fallback a cold start settles on", async () => {
      vi.mocked(window.electron.system.getAgentVersion).mockImplementation(async (agentId) => ({
        agentId,
        installedVersion: agentId === "claude" ? "0.9.0" : null,
        latestVersion: null,
        updateAvailable: false,
        lastChecked: null,
      }));
      mockGetCliAvailabilityState.mockReturnValue({ availability: {}, isInitialized: false });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", message: expect.stringMatching(/0\.9\.0/) })
      );
    });

    it("probes an agent the panel comes to prefer while another probe is out", async () => {
      mockGetAgentPrefsState.mockReturnValue({ defaultAgent: "codex" });
      mockGetCliAvailabilityState.mockReturnValue({
        availability: allAvailability({ antigravity: "ready", copilot: "ready" }),
        isInitialized: true,
      });
      Object.assign(window.electron.help, {
        listPendingHibernationSlots: vi.fn().mockResolvedValue([1]),
        peekPendingHibernation: vi.fn(async () => ({
          agentId: "antigravity",
          agentSessionId: "s",
          cwd: "/repo",
        })),
      });
      vi.mocked(window.electron.system.getAgentVersion).mockImplementation(async (agentId) => {
        // A preference synced from the host lands mid-probe, naming an agent
        // whose CLI is below its floor.
        if (agentId === "antigravity") useHelpPanelStore.setState({ preferredAgentId: "copilot" });
        return {
          agentId,
          installedVersion: agentId === "copilot" ? "1.0.0" : "9.9.9",
          latestVersion: null,
          updateAvailable: false,
          lastChecked: null,
        };
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.system.getAgentVersion).toHaveBeenCalledWith(
        "copilot",
        expect.anything()
      );
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "codex", slot: 0 })
      );
    });

    it("refuses silently for a caller that asked for a vacant lane", async () => {
      agyVersion("1.0.0");

      const result = await action.run(
        { agentId: "antigravity", slot: 1, vacantOnly: true },
        stubCtx
      );

      expect(result).toBeUndefined();
      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
      expect(mockNotify).not.toHaveBeenCalled();
    });

    it("reads the CLI afresh after a refusal, so an update is seen without a restart", async () => {
      agyVersion("1.4.12");
      await action.run({ agentId: "antigravity" }, stubCtx);
      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();

      agyVersion("1.5.5");
      mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-agy" } });
      await action.run({ agentId: "antigravity" }, stubCtx);

      expect(vi.mocked(window.electron.system.getAgentVersion).mock.calls.at(-1)).toEqual([
        "antigravity",
        true,
      ]);
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);

      // Once it passes, launches go back to the cached version.
      await action.run({ agentId: "antigravity" }, stubCtx);
      expect(vi.mocked(window.electron.system.getAgentVersion).mock.calls.at(-1)).toEqual([
        "antigravity",
        false,
      ]);
    });

    it("launches and binds Antigravity once its CLI meets the floor", async () => {
      agyVersion("1.5.5");
      mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-agy" } });

      const result = await action.run({ agentId: "antigravity", slot: 0 }, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "antigravity", slot: 0 })
      );
      expect(result).toMatchObject({
        slot: 0,
        terminalId: "term-agy",
        sessionId: "sess-default",
        agentId: "antigravity",
      });
      expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
      expect(useHelpPanelStore.getState().sessions[0]?.agentId).toBe("antigravity");
    });
  });

  it("adds no launch flags for an explicit CLI default", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    (window.electron.helpAssistant.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      modelIds: { claude: "" },
      customArgs: "",
    });

    await action.run({ agentId: "claude" }, stubCtx);

    const payload = mockDispatch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("agentLaunchFlags");
  });

  it("never launches an agent with a model saved for a different agent", async () => {
    vi.mocked(window.electron.help.getFolderPath).mockResolvedValue("/mock/help");
    vi.mocked(window.electron.helpAssistant.getSettings).mockResolvedValue({
      docSearch: true,
      daintreeControl: true,
      runbookSearch: true,
      tier: "core",
      bypassPermissions: false,
      auditRetention: 7,
      modelIds: { claude: "opus" },
      customArgs: "",
      idleHibernateMinutes: 5,
      loadGlobalHooksAndServers: false,
      daintreeConfirmations: "inherit",
      daintreeConfirmationsExcept: [],
      acceptRemoteControl: true,
      coordinatorUsageLimit: "ask",
    });

    await action.run({ agentId: "codex" }, stubCtx);

    const [, dispatchArg] = mockDispatch.mock.calls[0] ?? [];
    expect(dispatchArg).toMatchObject({ agentId: "codex" });
    expect(dispatchArg).not.toHaveProperty("agentLaunchFlags");
  });

  it("uses the user's preferred default agent when available", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: "codex" });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability(),
      isInitialized: true,
    });

    await action.run(undefined, stubCtx);

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "codex", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
  });

  it("skips a preferred default the assistant gate would refuse (#12262)", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    // Gemini is installed and launchable from the toolbar, but its supports
    // block sits at `tier: "deprecated"`, so `provisionSession` refuses it.
    // The implicit default has to skip it rather than resolve into that
    // refusal — this suite mocks provisioning, so nothing else would notice.
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: "gemini" });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability(),
      isInitialized: true,
    });

    await action.run(undefined, stubCtx);

    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "gemini" }),
      { source: "user" }
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "claude", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
  });

  it("falls back to first available agent when default is unavailable", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: "codex" });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability({ codex: "missing" }),
      isInitialized: true,
    });

    await action.run(undefined, stubCtx);

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "claude", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
  });

  it("resolves to codex when claude, opencode, and gemini are unavailable", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: undefined });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability({
        claude: "missing",
        opencode: "missing",
        gemini: "missing",
      }),
      isInitialized: true,
    });

    await action.run(undefined, stubCtx);

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "codex", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
  });

  it("falls back to claude when CLI availability store is not initialized", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: undefined });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability({
        claude: "missing",
        gemini: "missing",
        codex: "missing",
        opencode: "missing",
      }),
      isInitialized: false,
    });

    await action.run(undefined, stubCtx);

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "claude", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
  });

  it("uses agentId from args when provided", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentPrefsState.mockReturnValue({ defaultAgent: "claude" });

    await action.run({ agentId: "codex" }, stubCtx);

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "codex", cwd: "/mock/help", location: "overlay" }),
      { source: "user" }
    );
  });

  it("shows notification and does not dispatch when help folder is null", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await action.run(undefined, stubCtx);

    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Help agent",
      })
    );
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("does not pass a model arg, even when stale assistantModelId is persisted in agent settings", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetAgentSettingsState.mockReturnValue({
      settings: { agents: { claude: { assistantModelId: "claude-opus-4-6" } } },
    });

    await action.run(undefined, stubCtx);

    const firstCall = mockDispatch.mock.calls[0];
    const dispatchArg = firstCall?.[1] as Record<string, unknown> | undefined;
    expect(dispatchArg).toBeDefined();
    expect(dispatchArg).not.toHaveProperty("model");
    expect(dispatchArg).not.toHaveProperty("modelId");
    expect(dispatchArg).not.toHaveProperty("agentModelId");
  });

  it("provisions a help session and threads sessionPath as cwd with full DAINTREE_* env when a project is active", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-1", path: "/repo" },
    });
    (window.electron.help.provisionSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      sessionId: "sess-1",
      sessionPath: "/sessions/sess-1",
      token: "tok-abc",
      tier: "core",
      mcpUrl: "http://127.0.0.1:45454/sse",
      windowId: 5,
    });
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.provisionSession).toHaveBeenCalledWith({
      projectId: "proj-1",
      projectPath: "/repo",
      agentId: "claude",
      context: {},
      // #12108: the action names its lane explicitly rather than letting main
      // default it, so the session it mints is the one it binds into.
      slot: 0,
    });
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({
        agentId: "claude",
        cwd: "/sessions/sess-1",
        env: {
          DAINTREE_MCP_TOKEN: "tok-abc",
          DAINTREE_MCP_URL: "http://127.0.0.1:45454/sse",
          DAINTREE_WINDOW_ID: "5",
          DAINTREE_PROJECT_ID: "proj-1",
        },
      }),
      { source: "user" }
    );
  });

  it("snapshots the action context synchronously before the getFolderPath await (#8317)", async () => {
    // getContext returns the value captured at call time. Resolve
    // getFolderPath only after we've mutated what getContext would return —
    // proving the capture happened on the synchronous first line, not after
    // the await (the stale-read race this fix closes; lesson #5087).
    mockGetContext.mockReturnValue({ focusedWorktreeId: "wt-at-launch" });
    let resolveFolder: (v: string) => void = () => {};
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise<string>((r) => {
        resolveFolder = r;
      })
    );
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-1", path: "/repo" },
    });
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    const runPromise = action.run(undefined, stubCtx);
    // Focus and the workspace drift while the run body's chunk and
    // getFolderPath are still pending.
    mockGetContext.mockReturnValue({ focusedWorktreeId: "wt-drifted" });
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-drifted", path: "/drifted" },
    });
    resolveFolder("/mock/help");
    await runPromise;

    expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectPath: "/repo",
        context: { focusedWorktreeId: "wt-at-launch" },
      })
    );
  });

  // #11068: switching to a scratch clears `currentProject` by design, so the
  // action must fall back to the scratch pointer instead of reporting that
  // project state is "still loading" and refusing to launch.
  it("provisions against the active scratch when no project is active", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({ currentProject: null, isBootstrapped: true });
    mockGetScratchState.mockReturnValue({
      currentScratch: { id: "scratch-1", path: "/scratches/scratch-1" },
    });
    (window.electron.help.provisionSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      sessionId: "sess-s1",
      sessionPath: "/sessions/sess-s1",
      token: "tok-s1",
      tier: "core",
      mcpUrl: null,
      windowId: 3,
    });
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "scratch-1",
        projectPath: "/scratches/scratch-1",
        agentId: "claude",
      })
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({
        env: expect.objectContaining({ DAINTREE_PROJECT_ID: "scratch-1" }),
      }),
      { source: "user" }
    );
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("prefers the project over a stale scratch pointer when both are somehow set", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-1", path: "/repo" },
      isBootstrapped: true,
    });
    mockGetScratchState.mockReturnValue({
      currentScratch: { id: "scratch-1", path: "/scratches/scratch-1" },
    });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj-1", projectPath: "/repo" })
    );
  });

  it("reports no active workspace — not 'still loading' — when project state has settled empty", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({ currentProject: null, isBootstrapped: true });
    mockGetScratchState.mockReturnValue({ currentScratch: null });
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("No project or scratch workspace is active"),
      })
    );
  });

  it("still reports loading when project state has not bootstrapped yet", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({ currentProject: null, isBootstrapped: false });
    mockGetScratchState.mockReturnValue({ currentScratch: null });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("still loading"),
      })
    );
  });

  it("does not launch when provisioning returns null", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    (window.electron.help.provisionSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

    await action.run(undefined, stubCtx);

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Assistant couldn't start",
      })
    );
  });

  it("does not launch when provisioning reports the assistant services aren't ready", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    const err = new Error("port collision") as Error & { code: string };
    err.code = "MCP_SERVER_NOT_STARTED";
    (window.electron.help.provisionSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(err);

    await action.run(undefined, stubCtx);

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Assistant couldn't start",
        message: expect.stringContaining("assistant services didn't start"),
      })
    );
  });

  it("revokes the session when agent.launch fails", async () => {
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-1", path: "/repo" },
    });
    (window.electron.help.provisionSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      sessionId: "sess-fail",
      sessionPath: "/sessions/sess-fail",
      token: "tok-fail",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });
    mockDispatch.mockResolvedValue({ ok: false });

    await action.run(undefined, stubCtx);

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-fail");
  });

  it("revokes and removes the terminal when the lane is closed mid-launch (#12108)", async () => {
    // The lane is read before the provision await and used to bind after the
    // dispatch. `setTerminal` refuses a lane that is gone, so without an
    // explicit teardown the spawned PTY would keep a live bearer while
    // belonging to no lane — and no longer be filtered out of the dock.
    (window.electron.help.getFolderPath as ReturnType<typeof vi.fn>).mockResolvedValue(
      "/mock/help"
    );
    mockGetProjectState.mockReturnValue({
      currentProject: { id: "proj-1", path: "/repo" },
      isBootstrapped: true,
    });
    (window.electron.help.provisionSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      sessionId: "sess-orphan",
      sessionPath: "/sessions/sess-orphan",
      token: "tok-orphan",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });

    const lane = useHelpPanelStore.getState().openSlot();
    expect(lane).toBe(1);
    // The user hits the tab's close button while provision/dispatch is still
    // outstanding.
    mockDispatch.mockImplementation(async () => {
      useHelpPanelStore.getState().closeSlot(1);
      return { ok: true, result: { terminalId: "term-orphan" } };
    });

    try {
      await action.run(undefined, stubCtx);
    } finally {
      mockDispatch.mockReset();
      useHelpPanelStore.setState({ sessions: { 0: useHelpPanelStore.getState().sessions[0]! } });
      useHelpPanelStore.getState().setActiveSlot(0);
    }

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-orphan");
    expect(mockRemovePanel).toHaveBeenCalledWith("term-orphan");
    expect(window.electron.help.markTerminal).not.toHaveBeenCalled();
    expect(useHelpPanelStore.getState().sessions[1]).toBeUndefined();
  });

  describe("lane choice (#13192)", () => {
    function provisionedSlot(): unknown {
      return vi.mocked(window.electron.help.provisionSession).mock.calls[0]?.[0]?.slot;
    }

    beforeEach(() => {
      vi.mocked(window.electron.help.getFolderPath).mockResolvedValue("/mock/help");
      mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-help" } });
    });

    it("launches into the active tab when it is empty", async () => {
      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(0);
      const state = useHelpPanelStore.getState();
      expect(state.sessions[0]?.terminalId).toBe("term-help");
      expect(Object.keys(state.sessions)).toEqual(["0"]);
      expect(state.isOpen).toBe(true);
    });

    it("opens a new tab beside a live session and leaves that session alone", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");

      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(1);
      expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
      expect(mockRemovePanel).not.toHaveBeenCalled();
      const state = useHelpPanelStore.getState();
      expect(state.sessions[0]).toMatchObject({ terminalId: "term-live", sessionId: "sess-live" });
      expect(state.sessions[1]).toMatchObject({
        terminalId: "term-help",
        agentId: "claude",
        sessionId: "sess-default",
      });
      expect(state.activeSlot).toBe(1);
      expect(state.isOpen).toBe(true);
    });

    it("selects the new tab and asks the panel to reveal it when the panel is already open", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      useHelpPanelStore.getState().setOpen(true);
      const focusBefore = useHelpPanelStore.getState().focusRequest;

      await action.run(undefined, stubCtx);

      const state = useHelpPanelStore.getState();
      expect(state.activeSlot).toBe(1);
      expect(state.focusRequest).toBe(focusBefore + 1);
    });

    it("does not create the new tab until the session is bound", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      let laneDuringLaunch: unknown = "unset";
      mockDispatch.mockImplementation(async () => {
        laneDuringLaunch = useHelpPanelStore.getState().sessions[1];
        return { ok: true, result: { terminalId: "term-help" } };
      });

      await action.run(undefined, stubCtx);

      // An empty lane mounted mid-launch could auto-launch its own session into
      // the slot this one was provisioned for.
      expect(laneDuringLaunch).toBeUndefined();
      expect(useHelpPanelStore.getState().sessions[1]?.terminalId).toBe("term-help");
    });

    it("launches into exactly the lane a caller names, refusing to displace and reporting the lane", async () => {
      const result = await action.run({ slot: 2, vacantOnly: true }, stubCtx);

      expect(provisionedSlot()).toBe(2);
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ slot: 2, vacantOnly: true })
      );
      expect(result).toMatchObject({ slot: 2, terminalId: "term-help", agentId: "claude" });
    });

    it("gives way when something else binds the stale lane while it launches", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-dead", "claude", "sess-dead");
      vi.mocked(window.electron.help.provisionSession).mockImplementationOnce(async () => {
        // The lane's own controller started a session there meanwhile.
        useHelpPanelStore.getState().setTerminal(0, "term-other", "claude", "sess-other");
        return {
          sessionId: "sess-new",
          sessionPath: "/mock/help",
          token: "tok-new",
          tier: "core",
          mcpUrl: null,
          windowId: 1,
        };
      });

      const result = await action.run({ slot: 0, vacantOnly: true }, stubCtx);

      expect(result).toBeUndefined();
      expect(useHelpPanelStore.getState().sessions[0]).toMatchObject({
        terminalId: "term-other",
        sessionId: "sess-other",
      });
      expect(window.electron.help.revokeSession).not.toHaveBeenCalledWith("sess-other");
      expect(mockRemovePanel).not.toHaveBeenCalledWith("term-other", expect.anything());
      // Its own new terminal goes instead.
      expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-new");
      expect(mockRemovePanel).toHaveBeenCalledWith("term-help");
    });

    it("opens a hub-started assistant with the opening that asks it no question", async () => {
      await action.run({ slot: 1, vacantOnly: true, greeting: "hub" }, stubCtx);

      expect(mockDispatch).toHaveBeenCalledWith(
        "agent.launch",
        expect.objectContaining({ prompt: HUB_STARTED_ASSISTANT_GREETING }),
        { source: "user" }
      );
      expect(HUB_STARTED_ASSISTANT_GREETING.trim().endsWith("?")).toBe(false);
    });

    it("gives a caller that named a busy lane nothing, with no tab opened and no toast", async () => {
      // The view's tab could be stale, so main decides; it refuses a lane its assistant runs in.
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      vi.mocked(window.electron.help.provisionSession).mockRejectedValueOnce(
        new Error("[HelpSessionError|LANE_OCCUPIED] An assistant is already running in that lane")
      );

      const result = await action.run({ slot: 0, vacantOnly: true }, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ slot: 0, vacantOnly: true })
      );
      expect(result).toBeUndefined();
      expect(mockNotify).not.toHaveBeenCalled();
      expect(useHelpPanelStore.getState().isOpen).toBe(false);
      expect(useHelpPanelStore.getState().sessions[0]).toMatchObject({
        terminalId: "term-live",
        sessionId: "sess-live",
      });
      expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalledWith(
        "agent.launch",
        expect.anything(),
        expect.anything()
      );
    });

    it("lets go of a lane whose assistant went with its host once main finds nothing there (#13392)", async () => {
      // The host restarted with the link down: the exit never arrived.
      useHelpPanelStore.getState().setTerminal(0, "term-dead", "claude", "sess-dead");
      useHelpPanelStore.getState().setHibernateSession("proj-default", 0, {
        sessionId: "agent-dead",
        cwd: "/repo",
        agentId: "claude",
      });
      const result = await action.run({ slot: 0, vacantOnly: true }, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ slot: 0, vacantOnly: true })
      );
      // Released without killing anything, before the new assistant binds.
      expect(mockRemovePanel).toHaveBeenCalledWith("term-dead", { backendAlreadyClosed: true });
      expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-dead");
      expect(result).toMatchObject({ slot: 0, terminalId: "term-help" });
      expect(useHelpPanelStore.getState().sessions[0]?.terminalId).toBe("term-help");
    });

    it("prefers an existing empty tab over opening another", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      useHelpPanelStore.getState().ensureSlot(2);

      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(2);
      const state = useHelpPanelStore.getState();
      expect(state.sessions[1]).toBeUndefined();
      expect(state.sessions[2]?.terminalId).toBe("term-help");
      expect(state.activeSlot).toBe(2);
    });

    it("never launches over a tab holding a hibernated conversation", async () => {
      useHelpPanelStore.getState().setHibernateSession("proj-default", 0, {
        sessionId: "agent-s",
        cwd: "/repo",
        agentId: "claude",
      });

      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(1);
      expect(useHelpPanelStore.getState().sessions[0]?.terminalId).toBeNull();
    });

    it("refuses without provisioning when every tab holds a session", async () => {
      const store = useHelpPanelStore.getState();
      store.setTerminal(0, "term-a", "claude", "sess-a");
      for (const slot of ASSISTANT_SLOTS.filter((slot) => slot !== 0)) {
        store.ensureSlot(slot);
        useHelpPanelStore.getState().setTerminal(slot, `term-${slot}`, "claude", `sess-${slot}`);
      }

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning", title: "Assistant tabs full" })
      );
      const state = useHelpPanelStore.getState();
      expect(state.sessions[0]?.terminalId).toBe("term-a");
      expect(state.activeSlot).toBe(0);
      expect(state.isOpen).toBe(true);
    });

    it("counts a closed tab's hibernated conversation as in use", async () => {
      const store = useHelpPanelStore.getState();
      store.setTerminal(0, "term-a", "claude", "sess-a");
      // Every other tab is live, so the closed one is the only slot left.
      for (const slot of ASSISTANT_SLOTS.filter((slot) => slot !== 0 && slot !== 2)) {
        store.ensureSlot(slot);
        useHelpPanelStore.getState().setTerminal(slot, `term-${slot}`, "claude", `sess-${slot}`);
      }
      useHelpPanelStore.getState().setHibernateSession("proj-default", 2, {
        sessionId: "agent-s",
        cwd: "/repo",
        agentId: "claude",
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
      expect(useHelpPanelStore.getState().sessions[2]).toBeUndefined();
    });

    it("starts the default beside a sibling tab running another agent (#13442)", async () => {
      // Lanes on different agents run in directories of their own, so a tab
      // someone opened on another agent doesn't move later launches off the default.
      useHelpPanelStore.getState().setTerminal(0, "term-live", "codex", "sess-live");

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 1 })
      );
      expect(mockDispatch).toHaveBeenCalledWith(
        "agent.launch",
        expect.objectContaining({ agentId: "claude" }),
        expect.anything()
      );
      expect(useHelpPanelStore.getState().sessions[1]?.agentId).toBe("claude");
    });

    it("starts the assistant's own default ahead of the general agent default", async () => {
      // The general default is Claude; the assistant runs on Codex here.
      useHelpPanelStore.setState({ preferredAgentId: "codex" });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "codex", slot: 0 })
      );
    });

    it("starts the default rather than the agent a hibernated sibling will resume with", async () => {
      useHelpPanelStore.getState().setHibernateSession("proj-default", 0, {
        sessionId: "agent-s",
        cwd: "/repo",
        agentId: "codex",
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 1 })
      );
    });

    it("joins a sibling's agent while the default can't be resolved yet", async () => {
      // Before CLI availability is known the default is only a guess, and a
      // sibling lane is evidence of an agent this machine runs.
      mockGetCliAvailabilityState.mockReturnValue({ availability: {}, isInitialized: false });
      useHelpPanelStore.getState().setTerminal(0, "term-live", "codex", "sess-live");

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "codex", slot: 1 })
      );
    });

    it("joins a hibernated sibling's agent before CLI availability is known", async () => {
      mockGetCliAvailabilityState.mockReturnValue({ availability: {}, isInitialized: false });
      useHelpPanelStore.getState().setHibernateSession("proj-default", 0, {
        sessionId: "agent-s",
        cwd: "/repo",
        agentId: "codex",
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "codex", slot: 1 })
      );
    });

    it("skips a hibernated sibling's agent the assistant can no longer run", async () => {
      // Gemini is a deprecated assistant tier: main refuses to provision it.
      useHelpPanelStore.getState().setHibernateSession("proj-default", 0, {
        sessionId: "agent-s",
        cwd: "/repo",
        agentId: "gemini",
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 1 })
      );
    });

    it("skips a hibernated sibling's agent once its CLI can't launch", async () => {
      mockGetCliAvailabilityState.mockReturnValue({
        availability: allAvailability({ codex: "missing" }),
        isInitialized: true,
      });
      useHelpPanelStore.getState().setHibernateSession("proj-default", 0, {
        sessionId: "agent-s",
        cwd: "/repo",
        agentId: "codex",
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 1 })
      );
    });

    it("ignores another workspace's hibernated lanes", async () => {
      useHelpPanelStore.getState().setHibernateSession("proj-other", 0, {
        sessionId: "agent-s",
        cwd: "/x",
        agentId: "gemini",
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 0 })
      );
    });

    it("joins the agent main kept for the lane when the view came up cold (#13392)", async () => {
      // A host's background view after the host restarted: nothing running and
      // nothing in the view's own store, so only main knows what the lane ran.
      const kept: Record<number, string> = { 0: "codex" };
      Object.assign(window.electron.help, {
        listPendingHibernationSlots: vi.fn().mockResolvedValue([0]),
        peekPendingHibernation: vi.fn(async (_projectId: string, slot: number) =>
          kept[slot] ? { agentId: kept[slot], agentSessionId: "s", cwd: "/repo" } : null
        ),
      });

      await action.run(undefined, stubCtx);
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "codex", slot: 0 })
      );

      // The same rule as a hibernated sibling: only while the assistant can run it.
      kept[0] = "gemini";
      useHelpPanelStore.setState(useHelpPanelStore.getInitialState(), true);
      vi.mocked(window.electron.help.provisionSession).mockClear();
      await action.run(undefined, stubCtx);
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 0 })
      );
    });

    it("keeps an explicit agent even when a sibling runs a different one", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "codex", "sess-live");

      await action.run({ agentId: "claude" }, stubCtx);

      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude", slot: 1 })
      );
    });

    it("surfaces main's mixed-agent refusal for an explicit mismatch and changes nothing", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "codex", "sess-live");
      vi.mocked(window.electron.help.provisionSession).mockRejectedValue(
        new Error("[HelpSessionError|MIXED_AGENT_LANES] Another session runs codex")
      );

      await action.run({ agentId: "claude" }, stubCtx);

      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          message: expect.stringContaining(
            "Another session in this project is running a different agent"
          ),
        })
      );
      const state = useHelpPanelStore.getState();
      expect(Object.keys(state.sessions)).toEqual(["0"]);
      expect(state.sessions[0]?.terminalId).toBe("term-live");
      expect(state.activeSlot).toBe(0);
    });

    it("leaves no tab behind when provisioning a new slot throws", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      vi.mocked(window.electron.help.provisionSession).mockRejectedValue(new Error("boom"));

      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(1);
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(useHelpPanelStore.getState().sessions[1]).toBeUndefined();
      expect(useHelpPanelStore.getState().activeSlot).toBe(0);
    });

    it("revokes once and creates no tab when the launch yields no terminal", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: null } });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.revokeSession).toHaveBeenCalledTimes(1);
      expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-default");
      expect(window.electron.help.markTerminal).not.toHaveBeenCalled();
      expect(useHelpPanelStore.getState().sessions[1]).toBeUndefined();
    });

    it("sends overlapping launches to different slots", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let provisionCount = 0;
      vi.mocked(window.electron.help.provisionSession).mockImplementation(async (input) => {
        provisionCount += 1;
        if (provisionCount === 1) await firstHeld;
        return {
          sessionId: `sess-${input.slot}`,
          sessionPath: "/mock/help",
          token: "tok",
          tier: "core",
          mcpUrl: null,
          windowId: 1,
        };
      });
      let dispatchCount = 0;
      mockDispatch.mockImplementation(async () => {
        dispatchCount += 1;
        return { ok: true, result: { terminalId: `term-help-${dispatchCount}` } };
      });

      const first = action.run(undefined, stubCtx);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const second = action.run(undefined, stubCtx);
      await second;
      releaseFirst();
      await first;

      const slots = vi
        .mocked(window.electron.help.provisionSession)
        .mock.calls.map(([input]) => input.slot)
        .sort();
      expect(slots).toEqual([1, 2]);
      const state = useHelpPanelStore.getState();
      expect(state.sessions[0]?.terminalId).toBe("term-live");
      expect(state.sessions[1]?.sessionId).toBe("sess-1");
      expect(state.sessions[2]?.sessionId).toBe("sess-2");
    });

    it("does not overwrite a reused tab that another launch bound mid-flight", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      useHelpPanelStore.getState().ensureSlot(2);
      mockDispatch.mockImplementation(async () => {
        useHelpPanelStore.getState().setTerminal(2, "term-user", "claude", "sess-user");
        return { ok: true, result: { terminalId: "term-help" } };
      });

      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(2);
      expect(useHelpPanelStore.getState().sessions[2]).toMatchObject({
        terminalId: "term-user",
        sessionId: "sess-user",
      });
      expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-default");
      expect(mockRemovePanel).toHaveBeenCalledWith("term-help");
      expect(window.electron.help.markTerminal).not.toHaveBeenCalled();
    });

    it("leaves no tab behind when the launch into a new slot fails", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      mockDispatch.mockResolvedValue({ ok: false });

      await action.run(undefined, stubCtx);

      expect(provisionedSlot()).toBe(1);
      expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-default");
      const state = useHelpPanelStore.getState();
      expect(state.sessions[1]).toBeUndefined();
      expect(state.activeSlot).toBe(0);
      expect(state.sessions[0]?.terminalId).toBe("term-live");
    });

    it("tears its session down when a tab claimed the new slot mid-launch", async () => {
      useHelpPanelStore.getState().setTerminal(0, "term-live", "claude", "sess-live");
      mockDispatch.mockImplementation(async () => {
        const store = useHelpPanelStore.getState();
        store.ensureSlot(1);
        useHelpPanelStore.getState().setTerminal(1, "term-other", "claude", "sess-other");
        return { ok: true, result: { terminalId: "term-help" } };
      });

      await action.run(undefined, stubCtx);

      expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-default");
      expect(mockRemovePanel).toHaveBeenCalledWith("term-help");
      expect(useHelpPanelStore.getState().sessions[1]?.terminalId).toBe("term-other");
    });
  });
});

const PROJECT = { id: "proj-1", path: "/repo" };

function extractAction(id = "help.resumePastSession"): AnyActionDefinition {
  const registry: ActionRegistry = new Map();
  // Only `onOpenShortcuts` is reachable from the help actions.
  const callbacks = { onOpenShortcuts: vi.fn() } as unknown as ActionCallbacks;
  registerHelpActions(registry, callbacks);
  const factory = registry.get(id);
  if (!factory) throw new Error(`${id} not registered`);
  return factory();
}

function bindLane(slot: number, terminalId: string, agentId: string, agentSessionId?: string) {
  const store = useHelpPanelStore.getState();
  store.ensureSlot(slot);
  useHelpPanelStore.getState().setTerminal(slot, terminalId, agentId, `bearer-${slot}`);
  panelsById[terminalId] = { id: terminalId, kind: "terminal", agentSessionId };
}

describe("help.resumePastSession", () => {
  let action: AnyActionDefinition;
  const run = async (args?: unknown): Promise<unknown> => action.run(args, {});

  beforeEach(() => {
    vi.clearAllMocks();
    controllers.clear();
    for (const key of Object.keys(panelsById)) delete panelsById[key];
    mockGetProjectState.mockReturnValue({ currentProject: PROJECT, isBootstrapped: true });
    mockGetScratchState.mockReturnValue({ currentScratch: null });
    resetHelpPanelRuntimeGateForTests();
    markHelpPanelRuntimeMounted();
    useHelpPanelStore.setState(useHelpPanelStore.getInitialState(), true);
    usePaletteStore.setState({ activePaletteId: null });
    action = extractAction();
  });

  // Lane claims are module state held until the launch aimed at the lane
  // settles. Settle every launch so no claim outlives its test.
  afterEach(() => {
    for (const controller of controllers.values()) {
      for (const phase of ["provisioning", "idle"]) {
        controller.phase = phase;
        controller.listeners.forEach((listener) => listener());
      }
    }
  });

  it("stays out of the MCP surface", () => {
    expect(action.mcpVisibility).toBe("hidden");
  });

  it("opens the picker and the panel when called without a session", async () => {
    await run();
    expect(usePaletteStore.getState().activePaletteId).toBe("assistant-sessions");
    expect(useHelpPanelStore.getState().isOpen).toBe(true);
    expect(controllers.size).toBe(0);
  });

  it("focuses the tab already showing the conversation instead of resuming it again", async () => {
    bindLane(0, "term-0", "claude");
    bindLane(1, "term-1", "claude", "ABC-1");
    useHelpPanelStore.getState().setActiveSlot(0);

    const result = await run({ agentId: "claude", sessionId: "abc-1" });

    expect(result).toEqual({ outcome: "focused" });
    expect(useHelpPanelStore.getState().activeSlot).toBe(1);
    expect(controllers.size).toBe(0);
  });

  it("says the pick wasn't resumed while another device has control (#18396)", async () => {
    setLeaseInputBlock({
      kind: "driven-elsewhere",
      driverName: "greg-studio",
      projectId: "proj-1",
    });
    try {
      const result = await run({ agentId: "claude", sessionId: "abc-1" });

      expect(result).toEqual({ outcome: "unavailable" });
      expect(controllers.size).toBe(0);
      expect(useHelpPanelStore.getState().sessions[1]).toBeUndefined();
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Session not resumed",
          action: expect.objectContaining({ label: "Take control" }),
        })
      );
    } finally {
      _resetTerminalInputGateForTesting();
    }
  });

  it("resumes into the free active tab by exact id", async () => {
    const result = await run({ agentId: "claude", sessionId: "abc-1" });

    expect(result).toEqual({ outcome: "resumed" });
    expect(controllers.get(0)?.launchWhenReady).toHaveBeenCalledWith({
      agentId: "claude",
      replaceExisting: true,
      resumeTarget: { sessionId: "abc-1" },
    });
    expect(useHelpPanelStore.getState().isOpen).toBe(true);
  });

  it("opens a new tab when the open ones are busy, and claims it until the launch settles", async () => {
    bindLane(0, "term-0", "claude");

    expect(await run({ agentId: "claude", sessionId: "abc-1" })).toEqual({ outcome: "resumed" });
    expect(useHelpPanelStore.getState().sessions[1]).toBeDefined();
    expect(useHelpPanelStore.getState().activeSlot).toBe(1);
    const controller = controllers.get(1)!;
    expect(controller.launchWhenReady).toHaveBeenCalledTimes(1);

    // While the launch is in flight the lane stays claimed: a second pick
    // goes elsewhere rather than displacing it.
    controller.phase = "provisioning";
    controller.listeners.forEach((listener) => listener());
    await run({ agentId: "claude", sessionId: "def-2" });
    expect(controllers.get(2)?.launchWhenReady).toHaveBeenCalledTimes(1);
    expect(controller.launchWhenReady).toHaveBeenCalledTimes(1);
  });

  it("reports every tab busy instead of displacing one, then replaces the tab the user names", async () => {
    for (const slot of ASSISTANT_SLOTS) bindLane(slot, `term-${slot}`, "claude");

    expect(await run({ agentId: "claude", sessionId: "abc-1" })).toEqual({
      outcome: "lanes-full",
    });
    expect(controllers.size).toBe(0);

    expect(await run({ agentId: "claude", sessionId: "abc-1", slot: 1 })).toEqual({
      outcome: "resumed",
    });
    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({ replaceExisting: true, resumeTarget: { sessionId: "abc-1" } })
    );
    expect(useHelpPanelStore.getState().activeSlot).toBe(1);
  });

  it("refuses a named tab another resume is already heading for", async () => {
    bindLane(0, "term-0", "claude");
    bindLane(1, "term-1", "claude");
    bindLane(2, "term-2", "claude");
    await run({ agentId: "claude", sessionId: "abc-1", slot: 1 });
    controllers.get(1)!.phase = "provisioning";
    controllers.get(1)!.listeners.forEach((listener) => listener());

    expect(await run({ agentId: "claude", sessionId: "def-2", slot: 1 })).toEqual({
      outcome: "lanes-full",
    });
    expect(controllers.get(1)!.launchWhenReady).toHaveBeenCalledTimes(1);
  });

  it("says a tab is busy rather than dropping the pick when it is mid-launch", async () => {
    const { acquireHelpSessionController } =
      await import("@/controllers/helpSessionControllerRegistry");
    acquireHelpSessionController(0);
    controllers.get(0)!.phase = "provisioning";

    expect(await run({ agentId: "claude", sessionId: "abc-1" })).toEqual({
      outcome: "unavailable",
    });
    expect(controllers.get(0)!.launchWhenReady).not.toHaveBeenCalled();
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));

    // The refused pick left no claim behind.
    controllers.get(0)!.phase = "idle";
    expect(await run({ agentId: "claude", sessionId: "abc-1" })).toEqual({ outcome: "resumed" });
  });

  it("ignores a closed tab's capture when checking the agent", async () => {
    useHelpPanelStore.getState().setHibernateSession(PROJECT.id, 2, {
      sessionId: "old",
      cwd: "/help",
      agentId: "claude",
    });
    expect(await run({ agentId: "codex", sessionId: "thread-1" })).toEqual({
      outcome: "resumed",
    });
  });

  it("refuses a named tab that has since closed", async () => {
    expect(await run({ agentId: "claude", sessionId: "abc-1", slot: 2 })).toEqual({
      outcome: "lanes-full",
    });
    expect(controllers.size).toBe(0);
  });

  it("resumes a conversation captured for a closed tab back into that tab", async () => {
    useHelpPanelStore.getState().setHibernateSession(PROJECT.id, 2, {
      sessionId: "abc-1",
      cwd: "/help",
      agentId: "claude",
    });

    expect(await run({ agentId: "claude", sessionId: "abc-1" })).toEqual({ outcome: "resumed" });
    expect(useHelpPanelStore.getState().sessions[2]).toBeDefined();
    expect(controllers.get(2)?.launchWhenReady).toHaveBeenCalled();
  });

  it("resumes beside a tab running a different agent (#13442)", async () => {
    bindLane(0, "term-0", "claude");

    expect(await run({ agentId: "codex", sessionId: "thread-1" })).toEqual({
      outcome: "resumed",
    });
    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "codex", resumeTarget: { sessionId: "thread-1" } })
    );
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("allows a different agent when the tab running the other one is the one replaced", async () => {
    bindLane(0, "term-0", "claude");

    expect(await run({ agentId: "codex", sessionId: "thread-1", slot: 0 })).toEqual({
      outcome: "resumed",
    });
  });

  it("does nothing without a workspace", async () => {
    mockGetProjectState.mockReturnValue({ currentProject: null, isBootstrapped: true });

    expect(await run({ agentId: "claude", sessionId: "abc-1" })).toEqual({
      outcome: "unavailable",
    });
    expect(controllers.size).toBe(0);
  });

  it("keys captured entries by workspace, so another project's capture is not this tab's", async () => {
    useHelpPanelStore.getState().setHibernateSession("other-project", 2, {
      sessionId: "abc-1",
      cwd: "/help",
      agentId: "claude",
    });

    await run({ agentId: "claude", sessionId: "abc-1" });
    expect(controllers.get(0)?.launchWhenReady).toHaveBeenCalled();
    expect(controllers.get(2)).toBeUndefined();
  });
});

function helpTourShow(): AnyActionDefinition {
  const registry: ActionRegistry = new Map();
  // help.tour.show reaches no callback; every one is a stub.
  const callbacks: ActionCallbacks = new Proxy(Object.create(null), { get: () => vi.fn() });
  registerHelpActions(registry, callbacks);
  return registry.get("help.tour.show")!();
}

describe("help.newSessionWithAgent (#13442)", () => {
  let action: AnyActionDefinition;
  const run = async (agentId: string): Promise<unknown> => action.run({ agentId }, {});
  const kept: Record<number, string> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    controllers.clear();
    for (const key of Object.keys(panelsById)) delete panelsById[key];
    for (const key of Object.keys(kept)) delete kept[Number(key)];
    mockGetProjectState.mockReturnValue({ currentProject: PROJECT, isBootstrapped: true });
    mockGetScratchState.mockReturnValue({ currentScratch: null });
    Object.defineProperty(globalThis, "window", {
      value: {
        electron: {
          help: {
            listPendingHibernationSlots: vi.fn(async () => Object.keys(kept).map(Number)),
            peekPendingHibernation: vi.fn(async (_projectId: string, slot: number) =>
              kept[slot] ? { agentId: kept[slot], agentSessionId: "s", cwd: "/help" } : null
            ),
          },
        },
      },
      writable: true,
      configurable: true,
    });
    resetHelpPanelRuntimeGateForTests();
    markHelpPanelRuntimeMounted();
    useHelpPanelStore.setState(useHelpPanelStore.getInitialState(), true);
    action = extractAction("help.newSessionWithAgent");
  });

  afterEach(() => {
    for (const controller of controllers.values()) {
      for (const phase of ["provisioning", "idle"]) {
        controller.phase = phase;
        controller.listeners.forEach((listener) => listener());
      }
    }
  });

  it("is picked from the assistant's menus, never by an agent or the palette", () => {
    expect(action.mcpVisibility).toBe("hidden");
    expect(action.palette).toEqual({ mode: "hidden" });
  });

  it("opens no tab while another device has control (#18396)", async () => {
    bindLane(0, "term-0", "claude");
    setLeaseInputBlock({
      kind: "driven-elsewhere",
      driverName: "greg-studio",
      projectId: "proj-1",
    });
    try {
      expect(await run("codex")).toEqual({ outcome: "unavailable" });

      expect(useHelpPanelStore.getState().sessions[1]).toBeUndefined();
      expect(controllers.size).toBe(0);
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Session not started" })
      );
    } finally {
      _resetTerminalInputGateForTesting();
    }
  });

  it("starts the picked agent in a new tab beside a busy one, and leaves the default alone", async () => {
    bindLane(0, "term-0", "claude");
    const before = useHelpPanelStore.getState();
    const { hostAssistantAgentId, preferredAgentId } = before;

    expect(await run("codex")).toEqual({ outcome: "started" });

    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith({
      agentId: "codex",
      replaceExisting: true,
      pinAgent: true,
    });
    const after = useHelpPanelStore.getState();
    expect(after.sessions[1]).toBeDefined();
    expect(after.activeSlot).toBe(1);
    expect(after.isOpen).toBe(true);
    expect(after.hostAssistantAgentId).toBe(hostAssistantAgentId);
    expect(after.preferredAgentId).toBe(preferredAgentId);
    // The running tab is untouched.
    expect(controllers.has(0)).toBe(false);
    expect(after.sessions[0]?.terminalId).toBe("term-0");
  });

  it("gives the picked agent a hand-off as its first message (#18140)", async () => {
    bindLane(0, "term-0", "claude");

    expect(await action.run({ agentId: "codex", prompt: "Continue from here" }, {})).toEqual({
      outcome: "started",
    });

    // Never a takeover of whatever runs there by now: a hand-off provisions
    // only while nothing holds the slot.
    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith({
      agentId: "codex",
      replaceExisting: true,
      requestedId: expect.stringMatching(/^terminal-/),
      checkVersion: true,
      vacantOnly: true,
      pinAgent: true,
      seedPrompt: "Continue from here",
    });
  });

  it("starts over a kept conversation with the hand-off too (#18140)", async () => {
    bindLane(0, "term-0", "claude");
    for (const slot of [1, 2, 3, 4, 5]) kept[slot] = "claude";

    expect(await action.run({ agentId: "claude", prompt: "Continue from here" }, {})).toEqual({
      outcome: "started",
    });

    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({ vacantOnly: true, seedPrompt: "Continue from here" })
    );
  });

  it("still refuses a hand-off once every tab holds a session (#18140)", async () => {
    for (const slot of ASSISTANT_SLOTS) bindLane(slot, `term-${slot}`, "claude");

    expect(await action.run({ agentId: "codex", prompt: "Continue from here" }, {})).toEqual({
      outcome: "lanes-full",
    });
    expect(controllers.size).toBe(0);
  });

  it("treats a blank hand-off as none, leaving the agent waiting", async () => {
    await action.run({ agentId: "codex", prompt: "   " }, {});

    expect(controllers.get(0)?.launchWhenReady).toHaveBeenCalledWith({
      agentId: "codex",
      replaceExisting: true,
      pinAgent: true,
    });
  });

  it("fills the empty tab in front rather than opening another", async () => {
    expect(await run("codex")).toEqual({ outcome: "started" });

    expect(controllers.get(0)?.launchWhenReady).toHaveBeenCalledTimes(1);
    expect(Object.keys(useHelpPanelStore.getState().sessions)).toEqual(["0"]);
  });

  it("never lands on a tab main still keeps a conversation for", async () => {
    // A cold view: main kept slot 0's conversation, which this view's store
    // knows nothing about yet. Starting fresh there would take its place.
    kept[0] = "claude";

    expect(await run("codex")).toEqual({ outcome: "started" });

    expect(controllers.has(0)).toBe(false);
    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledTimes(1);
  });

  it("passes over an empty tab that is still starting the default, for the next free one", async () => {
    // Slot 0 is empty but its controller is mid auto-launch: this launch would
    // drop on its re-entrancy guard there.
    const listeners = new Set<() => void>();
    const starting = {
      launchWhenReady: vi.fn(),
      phase: "provisioning",
      listeners,
      getSnapshot: () => ({ phase: starting.phase }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    controllers.set(0, starting);

    expect(await run("codex")).toEqual({ outcome: "started" });

    expect(controllers.get(0)!.launchWhenReady).not.toHaveBeenCalled();
    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "codex" })
    );
  });

  it("starts nothing when it can't tell which tabs main still keeps", async () => {
    window.electron.help.listPendingHibernationSlots = vi.fn(async () => {
      throw new Error("ipc down");
    });

    expect(await run("codex")).toEqual({ outcome: "unavailable" });

    expect(controllers.size).toBe(0);
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
  });

  it("drops a Settings switch still waiting for a session, so it can't undo the pick", async () => {
    useHelpPanelStore.setState({ agentSwitchRequest: { id: 7, agentId: "claude" } });

    await run("codex");

    expect(useHelpPanelStore.getState().agentSwitchRequest).toBeNull();
  });

  it("says the tabs are full instead of displacing one", async () => {
    for (const slot of ASSISTANT_SLOTS) bindLane(slot, `term-${slot}`, "claude");

    expect(await run("codex")).toEqual({ outcome: "lanes-full" });

    expect(controllers.size).toBe(0);
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ type: "warning", title: "Assistant tabs full" })
    );
  });

  it("starts afresh over a conversation past sessions keeps once every free slot holds one (#16495)", async () => {
    // Slots an earlier scheduled run used, which have no tab of their own.
    bindLane(0, "term-0", "claude");
    for (const slot of [1, 2, 3, 4, 5]) kept[slot] = "claude";

    expect(await run("claude")).toEqual({ outcome: "started" });

    // Never a plain launch there, which would resume the Claude conversation the
    // slot held, nor one that takes the slot from whoever started in it since.
    expect(controllers.get(1)?.launchWhenReady).toHaveBeenCalledWith({
      agentId: "claude",
      replaceExisting: true,
      requestedId: expect.stringMatching(/^terminal-/),
      checkVersion: true,
      vacantOnly: true,
      pinAgent: true,
    });
    expect(useHelpPanelStore.getState().sessions[1]).toBeDefined();
  });

  it("says the tabs are full rather than start over a conversation past sessions can't bring back", async () => {
    bindLane(0, "term-0", "claude");
    for (const slot of [1, 2, 3, 4, 5]) kept[slot] = "gemini";

    expect(await run("codex")).toEqual({ outcome: "lanes-full" });

    expect(controllers.size).toBe(0);
    // One tab is open, so it doesn't say all six are.
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "No room for another session" })
    );
    // The slots without a tab are reachable from the warning itself (#18358).
    const { action } = mockNotify.mock.calls.at(-1)![0] as {
      action: { label: string; onClick: () => void };
    };
    expect(action.label).toBe("Manage kept conversations");
    action.onClick();
    expect(useKeptConversationsDialogStore.getState().projectId).toBe(PROJECT.id);
  });

  it("never starts an agent that can't resume over a kept conversation, which it would leave attached", async () => {
    bindLane(0, "term-0", "claude");
    for (const slot of [1, 2, 3, 4, 5]) kept[slot] = "claude";

    expect(await run("crush")).toEqual({ outcome: "lanes-full" });

    expect(controllers.size).toBe(0);
  });

  it("holds the tab it chose until the launch settles", async () => {
    bindLane(0, "term-0", "claude");
    await run("codex");
    const first = controllers.get(1)!;
    first.phase = "provisioning";
    first.listeners.forEach((listener) => listener());

    await run("codex");

    expect(first.launchWhenReady).toHaveBeenCalledTimes(1);
    expect(controllers.get(2)?.launchWhenReady).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a workspace", async () => {
    mockGetProjectState.mockReturnValue({ currentProject: null, isBootstrapped: true });

    expect(await run("codex")).toEqual({ outcome: "unavailable" });
    expect(controllers.size).toBe(0);
  });
});

describe("help.replaceGlobalAssistant (#18140)", () => {
  let action: AnyActionDefinition;
  let listGlobalAssistantSessions: ReturnType<typeof vi.fn>;
  let canRunGlobalAssistant: ReturnType<typeof vi.fn>;
  let replaceGlobalAssistant: ReturnType<typeof vi.fn>;
  const handoff = { agentId: "codex", prompt: "Continue from the hand-off" };
  const fromPlugin: ActionContext = { dispatchSource: "plugin", callerPluginId: "acme.handoff" };

  beforeEach(() => {
    vi.clearAllMocks();
    mockViewCached.mockReturnValue(false);
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability(),
      isInitialized: true,
    });
    listGlobalAssistantSessions = vi.fn(async () => [
      {
        slot: 0,
        coordinating: true,
        occupied: true,
        phase: "running",
        generation: 4,
        agentId: "claude",
        terminalId: "term-global",
      },
      { slot: 1, coordinating: false, occupied: false, phase: "absent", generation: 0 },
    ]);
    canRunGlobalAssistant = vi.fn(async () => true);
    replaceGlobalAssistant = vi.fn();
    Object.defineProperty(globalThis, "window", {
      value: {
        electron: {
          help: { listGlobalAssistantSessions, canRunGlobalAssistant, replaceGlobalAssistant },
        },
      },
      writable: true,
      configurable: true,
    });
    useGlobalAssistantReplaceConfirmStore.setState({ current: null, requestSeq: 0 });
    usePluginRuntimeStore.setState({ pluginMetaById: new Map() });
    action = extractAction("help.replaceGlobalAssistant");
  });

  it("is hidden from agents and the palette, and never repeated", () => {
    expect(action.mcpVisibility).toBe("hidden");
    expect(action.palette).toEqual({ mode: "hidden" });
    expect(action.nonRepeatable).toBe(true);
    expect(action.argsSchema!.safeParse({ agentId: "codex", prompt: "  " }).success).toBe(false);
  });

  it("asks the person about the run they're shown, and replaces nothing itself", async () => {
    usePluginRuntimeStore.setState({
      pluginMetaById: new Map([["acme.handoff", { devMode: false, displayName: "Hand-off" }]]),
    });

    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "awaiting-confirmation" });

    expect(canRunGlobalAssistant).toHaveBeenCalledWith("codex");
    // Counted, so the host mounts the dialog that asks.
    expect(useGlobalAssistantReplaceConfirmStore.getState().requestSeq).toBe(1);
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toMatchObject({
      agentId: "codex",
      prompt: "Continue from the hand-off",
      expected: { generation: 4, phase: "running" },
      currentAgentId: "claude",
      pluginName: "Hand-off",
    });
    expect(replaceGlobalAssistant).not.toHaveBeenCalled();
  });

  it("asks about the session that coordinates, named beside the other (#18143)", async () => {
    listGlobalAssistantSessions.mockResolvedValueOnce([
      { slot: 0, coordinating: false, occupied: true, phase: "running", generation: 4 },
      {
        slot: 1,
        coordinating: true,
        occupied: true,
        phase: "running",
        generation: 9,
        agentId: "antigravity",
      },
    ]);

    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "awaiting-confirmation" });

    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toMatchObject({
      slot: 1,
      expected: { generation: 9, phase: "running" },
      currentAgentId: "antigravity",
      namesSession: true,
    });
  });

  it("asks about the session a plugin names only when it is the one that coordinates (#18136)", async () => {
    const twoSessions = [
      {
        slot: 0,
        coordinating: true,
        occupied: true,
        phase: "running",
        generation: 4,
        agentId: "claude",
        terminalId: "term-global",
      },
      {
        slot: 1,
        coordinating: false,
        occupied: true,
        phase: "running",
        generation: 2,
        agentId: "codex",
        terminalId: "term-global-2",
      },
    ];
    listGlobalAssistantSessions.mockResolvedValue(twoSessions);

    expect(await action.run({ ...handoff, terminalId: "term-global-2" }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();

    expect(await action.run({ ...handoff, terminalId: "term-global" }, fromPlugin)).toEqual({
      outcome: "awaiting-confirmation",
    });
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toMatchObject({
      slot: 0,
      expected: { generation: 4, phase: "running" },
    });
  });

  it("names a project plugin it has no name for by its manifest id, never its instance key", async () => {
    await action.run(handoff, {
      dispatchSource: "plugin",
      callerPluginId: "project__p1__acme.handoff",
    });

    expect(useGlobalAssistantReplaceConfirmStore.getState().current?.pluginName).toBe(
      "acme.handoff"
    );
  });

  it("turns a second request away while one waits, keeping the first", async () => {
    await action.run(handoff, fromPlugin);
    const first = useGlobalAssistantReplaceConfirmStore.getState().current;
    expect(first).not.toBeNull();

    expect(await action.run({ agentId: "claude", prompt: "Another" }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBe(first);
  });

  it("isn't asked in a view nobody can see, or one showing another host", async () => {
    mockViewCached.mockReturnValue(true);
    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "unavailable" });

    mockViewCached.mockReturnValue(false);
    Object.assign(window, { __DAINTREE_HOST_ID__: { id: "host-b" } });
    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "unavailable" });

    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();
    expect(listGlobalAssistantSessions).not.toHaveBeenCalled();
  });

  it("isn't asked when the view is put away while the run is read", async () => {
    listGlobalAssistantSessions.mockImplementationOnce(async () => {
      mockViewCached.mockReturnValue(true);
      return [{ slot: 0, coordinating: true, occupied: false, phase: "absent", generation: 0 }];
    });

    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "unavailable" });
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();
  });

  it("isn't asked for an agent that can't run the assistant here", async () => {
    expect(await action.run({ ...handoff, agentId: "not-an-agent" }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    mockGetCliAvailabilityState.mockReturnValue({
      availability: allAvailability({ codex: "missing" }),
      isInitialized: true,
    });
    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "unavailable" });
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();
  });

  it("isn't asked about a hand-off the agent would read as an option", async () => {
    expect(await action.run({ ...handoff, prompt: "--yolo" }, {})).toEqual({
      outcome: "unavailable",
    });
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();
  });

  it("isn't asked when the global assistant can't be read", async () => {
    listGlobalAssistantSessions.mockRejectedValueOnce(new Error("ipc down"));

    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "unavailable" });
    expect(listGlobalAssistantSessions).toHaveBeenCalledTimes(1);
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();
  });

  it("isn't asked for an agent main won't run the global assistant on", async () => {
    // Installed and wired, but main won't run it: say a CLI older than its wiring needs.
    canRunGlobalAssistant.mockResolvedValueOnce(false);

    expect(await action.run(handoff, fromPlugin)).toEqual({ outcome: "unavailable" });
    expect(canRunGlobalAssistant).toHaveBeenCalledWith("codex");
    expect(listGlobalAssistantSessions).not.toHaveBeenCalled();
    expect(useGlobalAssistantReplaceConfirmStore.getState().current).toBeNull();
  });
});

describe("help.resumeGlobalConversation (#18169)", () => {
  let action: AnyActionDefinition;
  let listGlobalAssistantSessions: ReturnType<typeof vi.fn>;
  let listGlobalAssistantPastSessions: ReturnType<typeof vi.fn>;
  let resumeGlobalAssistantConversation: ReturnType<typeof vi.fn>;
  const fromPlugin: ActionContext = { dispatchSource: "plugin", callerPluginId: "acme.cos" };
  const pastOf = (slot: number) => ({
    slot,
    agentId: "claude",
    sessions: [
      { agentId: "claude", sessionId: `conv-${slot}`, title: `Talk in ${slot}`, updatedAt: 1 },
    ],
    unreadable: [],
    truncated: false,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockViewCached.mockReturnValue(false);
    listGlobalAssistantSessions = vi.fn(async () => [
      { slot: 0, coordinating: false, occupied: true, phase: "running", generation: 4 },
      { slot: 1, coordinating: true, occupied: true, phase: "absent", generation: 9 },
    ]);
    listGlobalAssistantPastSessions = vi.fn(async (slot: number) => pastOf(slot));
    resumeGlobalAssistantConversation = vi.fn();
    Object.defineProperty(globalThis, "window", {
      value: {
        electron: {
          help: {
            listGlobalAssistantSessions,
            listGlobalAssistantPastSessions,
            resumeGlobalAssistantConversation,
          },
        },
      },
      writable: true,
      configurable: true,
    });
    useGlobalAssistantResumeConfirmStore.setState({ current: null, requestSeq: 0 });
    usePluginRuntimeStore.setState({
      pluginMetaById: new Map([["acme.cos", { devMode: false, displayName: "Chief of staff" }]]),
    });
    action = extractAction("help.resumeGlobalConversation");
  });

  it("is hidden from agents and the palette, never repeated, and only asks", () => {
    expect(action.mcpVisibility).toBe("hidden");
    expect(action.palette).toEqual({ mode: "hidden" });
    expect(action.nonRepeatable).toBe(true);
    expect(action.danger).toBe("safe");
    expect(action.argsSchema!.safeParse({ agentSessionId: "" }).success).toBe(false);
    expect(action.argsSchema!.safeParse({ agentSessionId: "x", slot: 2 }).success).toBe(true);
    expect(action.argsSchema!.safeParse({ agentSessionId: "x", slot: 3 }).success).toBe(false);
  });

  it("asks about the coordinating session's conversation under main's title, and reopens nothing itself", async () => {
    expect(await action.run({ agentSessionId: "conv-1" }, fromPlugin)).toEqual({
      outcome: "awaiting-confirmation",
    });

    expect(listGlobalAssistantPastSessions).toHaveBeenCalledWith(1);
    expect(useGlobalAssistantResumeConfirmStore.getState().requestSeq).toBe(1);
    expect(useGlobalAssistantResumeConfirmStore.getState().current).toMatchObject({
      slot: 1,
      agentId: "claude",
      agentSessionId: "conv-1",
      title: "Talk in 1",
      expected: { generation: 9, phase: "absent" },
      pluginName: "Chief of staff",
      namesSession: true,
    });
    expect(resumeGlobalAssistantConversation).not.toHaveBeenCalled();
  });

  it("asks about the session it names", async () => {
    expect(await action.run({ agentSessionId: "conv-0", slot: 0 }, fromPlugin)).toEqual({
      outcome: "awaiting-confirmation",
    });
    expect(useGlobalAssistantResumeConfirmStore.getState().current).toMatchObject({
      slot: 0,
      expected: { generation: 4, phase: "running" },
    });
  });

  it("asks nothing about a conversation main doesn't list for that session", async () => {
    expect(await action.run({ agentSessionId: "conv-0" }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    expect(useGlobalAssistantResumeConfirmStore.getState().current).toBeNull();
  });

  it("asks nothing from a view nobody sees, nor while one waits", async () => {
    mockViewCached.mockReturnValue(true);
    expect(await action.run({ agentSessionId: "conv-1" }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    expect(listGlobalAssistantPastSessions).not.toHaveBeenCalled();

    mockViewCached.mockReturnValue(false);
    await action.run({ agentSessionId: "conv-1" }, fromPlugin);
    const first = useGlobalAssistantResumeConfirmStore.getState().current;
    expect(await action.run({ agentSessionId: "conv-0", slot: 0 }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    expect(useGlobalAssistantResumeConfirmStore.getState().current).toBe(first);
  });

  it("asks nothing when main can't be read", async () => {
    listGlobalAssistantPastSessions.mockRejectedValueOnce(new Error("gone"));
    expect(await action.run({ agentSessionId: "conv-1" }, fromPlugin)).toEqual({
      outcome: "unavailable",
    });
    expect(useGlobalAssistantResumeConfirmStore.getState().current).toBeNull();
  });
});

describe("help.tour.show", () => {
  it("still needs no arguments, so every existing caller keeps working", () => {
    const schema = helpTourShow().argsSchema!;
    expect(schema.safeParse(undefined).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(true);
  });

  it("accepts any tour id as a string and nothing else", () => {
    const schema = helpTourShow().argsSchema!;
    // Whether a tour is registered under it is the host's call, not validation's.
    expect(schema.safeParse({ tourId: "plugin:missing/tour" }).success).toBe(true);
    expect(schema.safeParse({ tourId: 7 }).success).toBe(false);
  });

  it("opens the Daintree tour without arguments and the named tour with one", async () => {
    mockRequestTour.mockReset();
    const action = helpTourShow();
    await action.run(undefined, {});
    await action.run({}, {});
    const acme = makePluginTourId("acme.tools", "welcome");
    await action.run({ tourId: acme }, {});
    expect(mockRequestTour.mock.calls).toEqual([[["daintree"]], [["daintree"]], [[acme]]]);
  });

  it("reads a plugin's tour id as its own local id", async () => {
    mockRequestTour.mockReset();
    const started = { status: "started", tourId: "acme.tools.welcome", runId: "r1" };
    mockRequestTour.mockResolvedValue(started);
    const action = helpTourShow();
    const result = await action.run({ tourId: "welcome" }, { callerPluginId: "acme.tools" });
    expect(mockRequestTour).toHaveBeenCalledWith(["acme.tools.welcome"]);
    // The start result is the action's result, so the plugin's dispatch sees it.
    expect(result).toBe(started);
    expect(action.resultSchema!.safeParse(started).success).toBe(true);
  });

  it("scopes a project plugin's local id to its own instance", async () => {
    mockRequestTour.mockReset();
    const instance = "project__p1__acme.tools";
    await helpTourShow().run({ tourId: "welcome" }, { callerPluginId: instance });
    expect(mockRequestTour).toHaveBeenCalledWith([`${instance}.welcome`]);
  });
});
