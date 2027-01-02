// @vitest-environment jsdom
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));

const remoteHostSupport = vi.hoisted(() => ({ supported: true }));
vi.mock("@/lib/remoteHosts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/remoteHosts")>()),
  isRemoteHostSupported: () => remoteHostSupport.supported,
}));
const remoteWindow = vi.hoisted(() => ({ hostName: null as string | null }));
vi.mock("@/hooks/useSettingsOwner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useSettingsOwner")>()),
  useRemoteHostName: () => remoteWindow.hostName,
}));
// Pins what the version probe last returned, so a render can pair a warning read
// for one agent with another agent: the gap before the probe's effect clears it.
const heldVersionWarning = vi.hoisted(() => ({
  value: undefined as
    | undefined
    | { agentId: string; agentName: string; installed: string; required: string },
}));
vi.mock("../Assistant/useAssistantVersionWarning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../Assistant/useAssistantVersionWarning")>();
  return {
    useAssistantVersionWarning: (agentId: string | null) => {
      const probed = actual.useAssistantVersionWarning(agentId);
      return heldVersionWarning.value ?? probed;
    },
  };
});
vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

// The icons barrel is imported transitively by ConfirmDialog → AppDialog →
// @/hooks → terminalRunIconRegistry, which references many brand icon names.
// Stub every named export so the test file doesn't need to enumerate them.
vi.mock("@/components/icons", () => {
  const stub = () => null;
  return {
    DaintreeIcon: ({ className }: { className?: string }) => (
      <span data-testid="daintree-icon" className={className} />
    ),
    McpServerIcon: ({ className }: { className?: string }) => (
      <span data-testid="mcp-icon" className={className} />
    ),
    SpinnerCircle: stub,
    HollowCircle: stub,
    InteractingCircle: stub,
    ExitedCircle: stub,
    UnreadCircle: stub,
    BlockedCircle: stub,
    DoneCircle: stub,
    IdleCircle: stub,
    NpmIcon: stub,
    YarnIcon: stub,
    PnpmIcon: stub,
    BunIcon: stub,
    PythonIcon: stub,
    ComposerIcon: stub,
    DockerIcon: stub,
    RustIcon: stub,
    GoIcon: stub,
    RubyIcon: stub,
    NodeIcon: stub,
    DenoIcon: stub,
    GradleIcon: stub,
    PhpIcon: stub,
    ViteIcon: stub,
    WebpackIcon: stub,
    KotlinIcon: stub,
    SwiftIcon: stub,
    TerraformIcon: stub,
    ElixirIcon: stub,
    SmilePlus: stub,
  };
});

interface SettingsSelectStubOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

vi.mock("../SettingsSelect", () => ({
  SettingsSelect: ({
    label,
    description,
    value,
    onValueChange,
    options,
    placeholder,
    isModified,
    onReset,
  }: {
    label: string;
    description?: React.ReactNode;
    value: string;
    onValueChange: (v: string) => void;
    options: SettingsSelectStubOption[];
    placeholder?: string;
    isModified?: boolean;
    onReset?: () => void;
  }) => (
    <label>
      {label}
      {description != null && <span>{description}</span>}
      <select aria-label={label} value={value} onChange={(e) => onValueChange(e.target.value)}>
        {placeholder != null && <option value="">{placeholder}</option>}
        {options.map((o) => (
          <option
            key={o.value}
            value={o.value}
            data-description={o.description}
            disabled={o.disabled}
          >
            {o.label}
          </option>
        ))}
      </select>
      {isModified && onReset && (
        <button type="button" aria-label={`Reset ${label} to default`} onClick={onReset} />
      )}
    </label>
  ),
}));

vi.mock("../SettingsInput", () => ({
  SettingsInput: ({
    label,
    value,
    onChange,
    placeholder,
    disabled,
    error,
  }: {
    label: string;
    value: string;
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
    placeholder?: string;
    disabled?: boolean;
    error?: string;
  }) => (
    <label>
      {label}
      <input
        aria-label={label}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        disabled={disabled}
      />
      {error && <span data-testid={`${label}-error`}>{error}</span>}
    </label>
  ),
}));

const helpPanelState = {
  preferredAgentId: null as string | null,
  hostAssistantAgentId: null as string | null,
  droppedPreferredAgentId: null as string | null,
  // The one lane on screen, flattened: `selectActiveSlot` projects the state as it.
  activeSlot: 0,
  sessionId: null as string | null,
  agentId: null as string | null,
  terminalId: null as string | null,
  globalSelected: false,
  globalTarget: null,
  setPreferredAgent: vi.fn(),
  clearDroppedPreferredAgent: vi.fn(),
};

vi.mock("@/store/helpPanelStore", () => {
  const store = (selector?: (s: typeof helpPanelState) => unknown) =>
    selector ? selector(helpPanelState) : helpPanelState;
  store.getState = () => helpPanelState;
  return {
    useHelpPanelStore: store,
    // #12108: the live-status card follows the lane on screen. This fixture is
    // flat and single-lane, so the selector projects it as that lane.
    selectActiveSlot: (s: typeof helpPanelState) => s,
    HELP_PANEL_MIN_WIDTH: 320,
    HELP_PANEL_MAX_WIDTH: 800,
    HELP_PANEL_DEFAULT_WIDTH: 380,
  };
});

const { mockGetAssistantSupportedAgentIds } = vi.hoisted(() => ({
  mockGetAssistantSupportedAgentIds: vi.fn<() => string[]>(() => ["claude"]),
}));

vi.mock("@/config/agents", () => ({
  getAgentIds: () => ["claude", "codex"],
  getAssistantSupportedAgentIds: () => mockGetAssistantSupportedAgentIds(),
  // `supports` must be present: the bypass card reads permissionBypass to
  // decide whether the selected agent has a bypass mechanism at all.
  getAgentConfig: (id: string) => {
    if (id === "claude")
      return {
        name: "Claude Code",
        assistantMinVersion: "2.0.0",
        supports: { permissionBypass: true, tier: "stable" },
      };
    if (id === "codex")
      return { name: "Codex", supports: { permissionBypass: true, tier: "stable" } };
    if (id === "antigravity")
      return {
        name: "Antigravity",
        assistantMinVersion: "1.0.0",
        supports: { permissionBypass: true, tier: "stable" },
      };
    // Assistant-wired but with no bypass mechanism of any kind — the shape a
    // user-defined agent takes.
    if (id === "byoa")
      return { name: "BYOA", supports: { permissionBypass: false, tier: "stable" } };
    // Has a DEFAULT_DANGEROUS_ARGS entry (--yolo) but opts out of bypass, so it
    // isolates the permissionBypass clause from the missing-flag clause.
    if (id === "gemini")
      return { name: "Gemini", supports: { permissionBypass: false, tier: "stable" } };
    return undefined;
  },
}));

import { DaintreeAssistantSettingsTab } from "../DaintreeAssistantSettingsTab";
import { ASSISTANT_LAUNCH_SECTION_ID } from "../Assistant/assistantSettingsModel";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useCliAvailabilityStore } from "@/store/cliAvailabilityStore";
import { actionService } from "@/services/ActionService";
import { DEFAULT_AGENT_SETTINGS } from "@shared/types/agentSettings";
import { SettingsValidationProvider } from "../SettingsValidationRegistry";
import {
  HELP_TIER_CUMULATIVE,
  HELP_TIER_INCREMENTAL,
} from "@shared/config/helpAssistantTierAllowlists";
import type { HelpAssistantTier } from "@shared/types";

const writeText = vi.fn().mockResolvedValue(undefined);

interface HelpApi {
  getGlobalAssistantState: ReturnType<typeof vi.fn>;
  onGlobalAssistantChanged: ReturnType<typeof vi.fn>;
}

interface HelpAssistantApi {
  getPresetChoices: ReturnType<typeof vi.fn>;
  getSettings: ReturnType<typeof vi.fn>;
  setSettings: ReturnType<typeof vi.fn>;
  getLiveSessionStatus: ReturnType<typeof vi.fn>;
}

interface McpServerApi {
  getStatus: ReturnType<typeof vi.fn>;
  getRuntimeState: ReturnType<typeof vi.fn>;
  setEnabled: ReturnType<typeof vi.fn>;
  rotateApiKey: ReturnType<typeof vi.fn>;
  getConfigSnippet: ReturnType<typeof vi.fn>;
  onRuntimeStateChanged: ReturnType<typeof vi.fn>;
  onGrantLifecycle: ReturnType<typeof vi.fn>;
  getAuditRecords: ReturnType<typeof vi.fn>;
  getLogRecords: ReturnType<typeof vi.fn>;
  getAuditStats: ReturnType<typeof vi.fn>;
  getTurnOutcomeRecords: ReturnType<typeof vi.fn>;
  getAuditConfig: ReturnType<typeof vi.fn>;
  setAuditEnabled: ReturnType<typeof vi.fn>;
  clearAuditLog: ReturnType<typeof vi.fn>;
}

interface SystemApi {
  getAgentVersion: ReturnType<typeof vi.fn>;
}

function installApi(
  helpAssistant: Partial<HelpAssistantApi> = {},
  mcpServer: Partial<McpServerApi> = {},
  system: Partial<SystemApi> = {},
  help: Partial<HelpApi> = {}
) {
  const helpDefaults: HelpAssistantApi = {
    getPresetChoices: vi.fn().mockResolvedValue({ app: {}, global: {}, projects: {} }),
    getSettings: vi.fn().mockResolvedValue({
      docSearch: true,
      daintreeControl: true,
      runbookSearch: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
      customArgs: "",
    }),
    setSettings: vi.fn().mockResolvedValue(undefined),
    getLiveSessionStatus: vi
      .fn()
      .mockResolvedValue({ connected: false, tier: "core", activeGrants: [] }),
  };
  const mcpDefaults: McpServerApi = {
    getStatus: vi.fn().mockResolvedValue({
      enabled: true,
      port: 45454,
      configuredPort: 45454,
      apiKey: "dnt-key-abc",
    }),
    getRuntimeState: vi.fn().mockResolvedValue({
      enabled: true,
      state: "ready",
      port: 45454,
      lastError: null,
    }),
    setEnabled: vi.fn().mockResolvedValue({
      enabled: true,
      port: 45454,
      configuredPort: 45454,
      apiKey: "dnt-key-abc",
    }),
    rotateApiKey: vi.fn().mockResolvedValue("dnt-key-new"),
    getConfigSnippet: vi.fn().mockResolvedValue('{ "url": "http://127.0.0.1:45454/mcp" }'),
    onRuntimeStateChanged: vi.fn(() => () => {}),
    onGrantLifecycle: vi.fn(() => () => {}),
    getAuditRecords: vi.fn().mockResolvedValue([]),
    getLogRecords: vi.fn().mockResolvedValue([]),
    getAuditStats: vi.fn().mockResolvedValue({ auth401Count: 0 }),
    getTurnOutcomeRecords: vi.fn().mockResolvedValue([]),
    getAuditConfig: vi.fn().mockResolvedValue({ enabled: true, maxRecords: 500 }),
    setAuditEnabled: vi
      .fn()
      .mockImplementation((next: boolean) => Promise.resolve({ enabled: next, maxRecords: 500 })),
    clearAuditLog: vi.fn().mockResolvedValue(undefined),
  };
  const systemDefaults: SystemApi = {
    // Indeterminate by default (no installed version) so the version probe
    // never raises a warning unless a test opts in with a concrete version.
    getAgentVersion: vi.fn().mockResolvedValue({
      agentId: "claude",
      installedVersion: null,
      latestVersion: null,
      updateAvailable: false,
      lastChecked: null,
    }),
  };
  const globalHelpDefaults: HelpApi = {
    getGlobalAssistantState: vi.fn().mockResolvedValue({
      slot: 0,
      phase: "absent",
      pinnedAgentId: null,
      coordinating: false,
      occupied: false,
      generation: 0,
      agentId: null,
      terminalId: null,
      attachments: [],
      inputOwner: null,
      inputEpoch: 0,
      subject: null,
      agentState: null,
    }),
    onGlobalAssistantChanged: vi.fn(() => () => {}),
  };
  window.electron = {
    help: { ...globalHelpDefaults, ...help },
    helpAssistant: { ...helpDefaults, ...helpAssistant },
    mcpServer: { ...mcpDefaults, ...mcpServer },
    system: { ...systemDefaults, ...system },
    agentCapabilities: {
      // The model picker (PR #10711) resolves the agent's model catalog on
      // mount. Default to none so the picker stays hidden and these tests
      // exercise the pre-picker layout they were written against.
      getResolvedModelList: vi.fn().mockResolvedValue(null),
    },
  } as unknown as typeof window.electron;
}

const initialCliAvailability = {
  availability: useCliAvailabilityStore.getState().availability,
  hasRealData: useCliAvailabilityStore.getState().hasRealData,
  lastCheckedAt: useCliAvailabilityStore.getState().lastCheckedAt,
};

describe("DaintreeAssistantSettingsTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCliAvailabilityStore.setState(initialCliAvailability);
    helpPanelState.preferredAgentId = null;
    helpPanelState.hostAssistantAgentId = null;
    helpPanelState.droppedPreferredAgentId = null;
    helpPanelState.sessionId = null;
    remoteWindow.hostName = null;
    heldVersionWarning.value = undefined;
    helpPanelState.setPreferredAgent = vi.fn();
    helpPanelState.clearDroppedPreferredAgent = vi.fn();
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude"]);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      writable: true,
      configurable: true,
    });
    installApi();
  });

  const waitForContent = (container: HTMLElement, text: string) =>
    waitFor(
      () => {
        expect(container.textContent).toContain(text);
      },
      { timeout: 5000 }
    );

  it("toggling doc search persists docSearch=false", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");

    const toggle = screen.getByRole("switch", { name: "Search documentation" });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({ docSearch: false });
    });
  });

  it("persists turning runbooks off from the switch under Daintree control", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Follow runbooks");

    const toggle = screen.getByRole("switch", { name: "Follow runbooks" });
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        runbookSearch: false,
      });
    });
  });

  it("disables the runbooks row under a Dependents reason while Daintree control is off, keeping its copy static", async () => {
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: false,
        runbookSearch: true,
        tier: "core" as const,
        bypassPermissions: false,
        auditRetention: 7,
      }),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(
      container,
      "Needs Daintree control. Runbooks are procedures for Daintree actions."
    );

    const toggle = screen.getByRole("switch", { name: "Follow runbooks" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(toggle.closest("[data-settings-dependents]")).not.toBeNull();
    const description =
      "Before each task, the assistant loads Daintree's step-by-step procedure for it";
    expect(container.textContent).toContain(description);
    expect(container.textContent).not.toContain(
      "Needs Daintree control. Runbooks are procedures for Daintree actions.Before"
    );
  });

  it("keeps the Daintree control and runbook descriptions the same in both switch states", async () => {
    const settings = {
      docSearch: true,
      daintreeControl: true,
      runbookSearch: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
    };
    installApi({ getSettings: vi.fn().mockResolvedValue(settings) });
    const { container, unmount } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Follow runbooks");
    const copy = (c: HTMLElement) =>
      ["Let the assistant call Daintree actions", "Before each task, the assistant loads"].map(
        (needle) => c.textContent?.includes(needle)
      );
    expect(copy(container)).toEqual([true, true]);
    expect(
      container.querySelector("[data-settings-dependents] p")?.textContent ?? ""
    ).not.toContain("Needs Daintree control");
    unmount();

    installApi({ getSettings: vi.fn().mockResolvedValue({ ...settings, daintreeControl: false }) });
    const off = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(off.container, "Needs Daintree control");
    expect(copy(off.container)).toEqual([true, true]);
  });

  it("marks the behavior switches modified only when they differ from their defaults, and resets them", async () => {
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: false,
        daintreeControl: false,
        tier: "core" as const,
        bypassPermissions: false,
        auditRetention: 7,
      }),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");

    const docReset = await screen.findByLabelText("Reset Search documentation to default");
    const controlReset = screen.getByLabelText("Reset Daintree control to default");

    fireEvent.click(docReset);
    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({ docSearch: true });
    });
    fireEvent.click(controlReset);
    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        daintreeControl: true,
      });
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("Reset Search documentation to default")).toBeNull();
      expect(screen.queryByLabelText("Reset Daintree control to default")).toBeNull();
    });
  });

  it("turning on bypass permissions reveals the inline warning copy", async () => {
    helpPanelState.preferredAgentId = "claude";
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Bypass Claude permission prompts");

    expect(container.textContent).not.toContain("unless an automation grant covers them");

    const toggle = screen.getByLabelText("Bypass Claude permission prompts during help sessions");
    fireEvent.click(toggle);

    await waitForContent(container, "unless an automation grant covers them");
    const warning = screen.getByTestId("assistant-bypass-warning");
    expect(warning.getAttribute("data-callout")).toBe("warning");
    expect(warning.closest("[data-settings-dependents]")).not.toBeNull();
    expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
      bypassPermissions: true,
    });
  });

  describe("Daintree confirmations (#12874)", () => {
    afterEach(() => {
      useAgentSettingsStore.setState({ settings: null });
    });

    it("follows the global setting while no assistant agent is chosen", async () => {
      useAgentSettingsStore.setState({
        settings: { ...DEFAULT_AGENT_SETTINGS, globalSkipPermissions: true },
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Daintree confirmations");
      expect(container.textContent).toContain("Follow agent setting");
      expect(container.textContent).toContain(
        "With no agent chosen, that's Settings > Agents > Skip permission prompts, which is on."
      );
    });

    it("names the assistant agent's own skip setting when it has one (#14141)", async () => {
      helpPanelState.preferredAgentId = "claude";
      useAgentSettingsStore.setState({
        settings: {
          ...DEFAULT_AGENT_SETTINGS,
          agents: { ...DEFAULT_AGENT_SETTINGS.agents, claude: { dangerousMode: "on" } },
          globalSkipPermissions: false,
        },
      });
      const dispatch = vi.spyOn(actionService, "dispatch");
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Daintree confirmations");
      expect(container.textContent).toContain(
        "By default it follows Claude Code's skip permission prompts setting, which is on, set on Claude Code."
      );
      const link = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Claude Code's skip permission prompts setting"
      );
      if (!link) throw new Error("expected the agent settings link");
      fireEvent.click(link);
      expect(dispatch).toHaveBeenCalledWith(
        "app.settings.openTab",
        { tab: "agents", subtab: "claude" },
        { source: "user" }
      );
      dispatch.mockRestore();
    });

    it("says the assistant agent inherits the global when it has no setting (#14141)", async () => {
      helpPanelState.preferredAgentId = "claude";
      useAgentSettingsStore.setState({
        settings: { ...DEFAULT_AGENT_SETTINGS, globalSkipPermissions: true },
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Daintree confirmations");
      expect(container.textContent).toContain(
        "Claude Code's skip permission prompts setting, which is on, inherited from Settings > Agents > Skip permission prompts."
      );
    });

    it("links to the global Skip permission prompts row (#12989)", async () => {
      const dispatch = vi.spyOn(actionService, "dispatch");
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Settings > Agents > Skip permission prompts");
      const link = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Settings > Agents > Skip permission prompts"
      );
      if (!link) throw new Error("expected the Skip permission prompts link");
      fireEvent.click(link);
      expect(dispatch).toHaveBeenCalledWith(
        "app.settings.openTab",
        { tab: "agents", subtab: "general", sectionId: "agents-skip-permissions" },
        { source: "user" }
      );
      dispatch.mockRestore();
    });

    it("says Daintree's confirmations are skipped under never ask with the global off (#12989)", async () => {
      helpPanelState.preferredAgentId = "claude";
      useAgentSettingsStore.setState({
        settings: { ...DEFAULT_AGENT_SETTINGS, globalSkipPermissions: false },
      });
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: true,
          auditRetention: 7,
          customArgs: "",
          daintreeConfirmations: "never-ask",
        }),
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "closing panels included, are skipped as well");
      expect(container.textContent).toContain("Never ask");
      expect(container.textContent).not.toContain("unless an automation grant covers them");
    });

    it("says Daintree's confirmations are skipped too when that is in effect", async () => {
      helpPanelState.preferredAgentId = "claude";
      useAgentSettingsStore.setState({
        settings: { ...DEFAULT_AGENT_SETTINGS, globalSkipPermissions: true },
      });
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: true,
          auditRetention: 7,
          customArgs: "",
        }),
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "closing panels included, are skipped as well");
      expect(container.textContent).not.toContain("unless an automation grant covers them");
    });

    it("lists the actions it can hand over under ask-except, the rest greyed with the reason (#16752)", async () => {
      helpPanelState.preferredAgentId = "claude";
      const setSettings = vi.fn().mockResolvedValue(undefined);
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: true,
          auditRetention: 7,
          customArgs: "",
          daintreeConfirmations: "ask-except",
          daintreeConfirmationsExcept: ["worktree.deleteOwned"],
        }),
        setSettings,
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Delete a worktree it created");
      expect(container.textContent).toContain(
        "except those ticked under Daintree confirmations below"
      );

      const box = (label: string) => {
        const found = Array.from(container.querySelectorAll('[role="checkbox"]')).find((el) =>
          el.closest("[data-settings-reset-scope]")?.textContent?.includes(label)
        );
        if (!found) throw new Error(`expected a checkbox for ${label}`);
        return found as HTMLElement;
      };
      expect(box("Delete a worktree it created").getAttribute("aria-checked")).toBe("true");
      expect(box("Delete any worktree").hasAttribute("disabled")).toBe(true);
      expect(container.textContent).toContain("Always asks: it moves the window you're using");

      fireEvent.click(box("Change a host's settings"));
      await waitFor(() =>
        expect(setSettings).toHaveBeenCalledWith({
          daintreeConfirmationsExcept: ["worktree.deleteOwned", "host.settings"],
        })
      );
    });

    // The confirm dialog can change the list while Settings is open (#16752):
    // switching from another mode keeps only the action it handed over, and an
    // untick here must not send the ticks it dropped back with it.
    it("applies a tick to the list as stored, never this tab's older copy", async () => {
      helpPanelState.preferredAgentId = "claude";
      const setSettings = vi.fn().mockResolvedValue(undefined);
      const base = {
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: true,
        auditRetention: 7,
        customArgs: "",
        daintreeConfirmations: "ask-except",
      };
      const getSettings = vi.fn().mockResolvedValue({
        ...base,
        daintreeConfirmationsExcept: ["worktree.retireOwned", "host.settings"],
      });
      installApi({ getSettings, setSettings });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Retire a worktree it created");
      getSettings.mockResolvedValue({
        ...base,
        daintreeConfirmationsExcept: ["worktree.deleteOwned"],
      });

      const box = Array.from(container.querySelectorAll('[role="checkbox"]')).find((el) =>
        el.closest("[data-settings-reset-scope]")?.textContent?.includes("Retire a worktree")
      ) as HTMLElement;
      fireEvent.click(box);

      await waitFor(() =>
        expect(setSettings).toHaveBeenCalledWith({
          daintreeConfirmationsExcept: ["worktree.deleteOwned"],
        })
      );
      expect(setSettings).toHaveBeenCalledTimes(1);
    });

    it("writes nothing when the stored list can't be read", async () => {
      helpPanelState.preferredAgentId = "claude";
      const setSettings = vi.fn().mockResolvedValue(undefined);
      const getSettings = vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: true,
        auditRetention: 7,
        customArgs: "",
        daintreeConfirmations: "ask-except",
        daintreeConfirmationsExcept: ["worktree.retireOwned", "host.settings"],
      });
      installApi({ getSettings, setSettings });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Retire a worktree it created");
      getSettings.mockRejectedValue(new Error("unreachable"));
      const readsBefore = getSettings.mock.calls.length;

      const box = Array.from(container.querySelectorAll('[role="checkbox"]')).find((el) =>
        el.closest("[data-settings-reset-scope]")?.textContent?.includes("Retire a worktree")
      ) as HTMLElement;
      fireEvent.click(box);
      await waitFor(() => expect(getSettings.mock.calls.length).toBe(readsBefore + 1));
      await Promise.resolve();

      expect(setSettings).not.toHaveBeenCalled();
      expect(box.getAttribute("aria-checked")).toBe("true");
    });

    it("offers ask-except to a host whose answer carries the list, and saves it (#16752)", async () => {
      helpPanelState.preferredAgentId = "claude";
      const setSettings = vi.fn().mockResolvedValue(undefined);
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: false,
          auditRetention: 7,
          customArgs: "",
          daintreeConfirmations: "always-ask",
          daintreeConfirmationsExcept: [],
        }),
        setSettings,
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Daintree confirmations");
      const combobox = screen.getByRole("combobox", { name: "Daintree confirmations" });
      await waitFor(() =>
        expect(within(combobox).queryByRole("option", { name: "Ask, except for…" })).toBeTruthy()
      );

      fireEvent.change(combobox, { target: { value: "ask-except" } });

      await waitFor(() =>
        expect(setSettings).toHaveBeenCalledWith({ daintreeConfirmations: "ask-except" })
      );
      await waitForContent(container, "Delete a worktree it created");
    });

    it("doesn't offer ask-except to a host whose answer has no list (#16752)", async () => {
      helpPanelState.preferredAgentId = "claude";
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: false,
          auditRetention: 7,
          customArgs: "",
          daintreeConfirmations: "always-ask",
        }),
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "Daintree confirmations");
      const select = within(screen.getByRole("combobox", { name: "Daintree confirmations" }));
      await waitFor(() => expect(select.queryByRole("option", { name: "Never ask" })).toBeTruthy());
      expect(select.queryByRole("option", { name: "Ask, except for…" })).toBeNull();
    });

    it("keeps the dialog copy while the assistant is set to always ask", async () => {
      helpPanelState.preferredAgentId = "claude";
      useAgentSettingsStore.setState({
        settings: { ...DEFAULT_AGENT_SETTINGS, globalSkipPermissions: true },
      });
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: true,
          auditRetention: 7,
          customArgs: "",
          daintreeConfirmations: "always-ask",
        }),
      });
      const { container } = render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      await waitForContent(container, "unless an automation grant covers them");
      expect(container.textContent).toContain("Always ask");
    });
  });

  // One stored boolean, a different mechanism per agent. Labelling them
  // all as Claude's flag reads as a no-op while silently enabling
  // auto-approval, so the copy has to follow the selected agent (#11879).
  it("labels the bypass toggle with the selected agent's own mechanism", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    helpPanelState.preferredAgentId = "codex";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Bypass Codex approvals and sandbox");

    expect(container.textContent).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(container.textContent).not.toContain("--dangerously-skip-permissions");
    expect(container.textContent).not.toContain("Bypass Claude permission prompts");

    const toggle = screen.getByLabelText("Bypass Codex approvals and sandbox during help sessions");
    fireEvent.click(toggle);

    // The warning has to name the sandbox: Codex's flag gives up more than a
    // confirmation gate, and understating that is the bug being fixed.
    await waitForContent(container, "outside its sandbox");
    expect(container.textContent).not.toContain("built-in (Bash, Write)");
    // Scoped to Codex's OWN approvals (#12119): an unqualified "without
    // approval" contradicts the host-confirmation exception appended below it.
    expect(container.textContent).toContain("without its own approval prompts");
  });

  it("names Antigravity and its flag in the bypass row once it's the selected agent (#16815)", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "antigravity", "codex"]);
    helpPanelState.preferredAgentId = "antigravity";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Bypass Antigravity permission prompts");

    const select = container.querySelector("select[aria-label='Agent']");
    if (!(select instanceof HTMLSelectElement)) throw new Error("select not found");
    expect(Array.from(select.options).map((o) => o.textContent ?? "")).toContain("Antigravity");
    expect(container.textContent).toContain("(passes --dangerously-skip-permissions)");
    expect(container.textContent).not.toContain("Bypass Claude permission prompts");
    expect(container.textContent).not.toContain("--dangerously-bypass-approvals-and-sandbox");

    fireEvent.click(
      screen.getByLabelText("Bypass Antigravity permission prompts during help sessions")
    );
    // Shell commands and edits outside the folder are the blast radius, not just MCP calls.
    await waitForContent(container, "runs shell commands, edits files and calls MCP tools");
    expect(container.textContent).not.toContain("built-in (Bash, Write)");
  });

  // #11907: with the permission gate off, the tool set carries most of the
  // remaining boundary, so the warning has to name it — and keep naming the
  // right one when the selector moves (a missing memo dependency would freeze
  // the old set in the copy while the selector reads the new one). #12119
  // stopped it claiming to be the *entire* boundary, so the assertions below
  // pin both halves: the set-named limit and the confirmation exception.
  it("names the configured tool set in the bypass warning and follows the selector", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    helpPanelState.preferredAgentId = "claude";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Bypass Claude permission prompts");

    // The switch stays disabled until the initial settings and MCP-status loads
    // both settle, and the heading above renders before that — clicking while
    // it's still disabled would drop the event and time out downstream.
    const toggle = screen.getByRole("switch", {
      name: "Bypass Claude permission prompts during help sessions",
    });
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(toggle);

    await waitForContent(
      container,
      "New sessions are limited to the Daintree actions in the Core tool set"
    );

    fireEvent.click(screen.getByRole("radio", { name: /^Full/ }));

    await waitForContent(
      container,
      "New sessions are limited to the Daintree actions in the Full tool set"
    );
    expect(container.textContent).not.toContain("in the Core tool set");
  });

  // The gate is what keeps a switch off agents where flipping it does nothing.
  it("hides the bypass toggle for an agent with no bypass mechanism", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "byoa"]);
    helpPanelState.preferredAgentId = "byoa";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Tool set");

    expect(screen.queryByRole("switch", { name: /bypass|auto-approve/i })).toBeNull();
  });

  it("hides the bypass toggle for an agent that opts out of permission bypass", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "gemini"]);
    helpPanelState.preferredAgentId = "gemini";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Tool set");

    // A dangerous flag exists for this agent, so only the supports declaration
    // keeps the switch away — and the launch path honours the same declaration.
    expect(screen.queryByRole("switch", { name: /bypass|auto-approve/i })).toBeNull();
    expect(container.textContent).not.toContain("--yolo");
  });

  it("follows the selection when the preferred agent changes", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    helpPanelState.preferredAgentId = "claude";

    const { container, rerender } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Bypass Claude permission prompts");

    helpPanelState.preferredAgentId = "codex";
    rerender(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitForContent(container, "Bypass Codex approvals and sandbox");
    expect(container.textContent).not.toContain("Bypass Claude permission prompts");
  });

  it("hides the bypass toggle and its warning while no agent is selected", async () => {
    helpPanelState.preferredAgentId = null;
    // Persisted ON: the warning banner must be gated on the agent too, not just
    // on the stored boolean, or it renders with no switch to turn it back off.
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: true,
        auditRetention: 7,
        customArgs: "",
      }),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Tool set");

    expect(screen.queryByRole("switch", { name: /bypass|auto-approve/i })).toBeNull();
    expect(container.textContent).not.toContain("unless an automation grant covers them");
  });

  describe("the only installed agent (#14987)", () => {
    const SOLE_COPY = "Using Claude Code, the only installed agent the assistant supports";
    const BLOCKER_COPY = "The assistant can't start until you choose one";

    // `probed: false` with real data is the startup cache before this view's own probe.
    function setCliAvailability(
      availability: Record<string, string>,
      hasRealData = true,
      probed = hasRealData
    ) {
      act(() => {
        useCliAvailabilityStore.setState({
          availability: availability as never,
          hasRealData,
          lastCheckedAt: probed ? 1 : null,
        });
      });
    }

    function renderTab() {
      return render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
    }

    function agentSelect(container: HTMLElement): HTMLSelectElement {
      const select = container.querySelector("select[aria-label='Agent']");
      if (!(select instanceof HTMLSelectElement)) throw new Error("agent select not found");
      return select;
    }

    it("names the only installed agent instead of saying the assistant can't start", async () => {
      setCliAvailability({ claude: "ready" });

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");

      expect(container.textContent).toContain(SOLE_COPY);
      expect(container.textContent).not.toContain(BLOCKER_COPY);
      // Naming the agent in use is not saving it.
      expect(agentSelect(container).value).toBe("");
      expect(helpPanelState.setPreferredAgent).not.toHaveBeenCalled();
    });

    it("still lets the user save that agent explicitly", async () => {
      setCliAvailability({ claude: "ready" });

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");
      fireEvent.change(agentSelect(container), { target: { value: "claude" } });

      expect(helpPanelState.setPreferredAgent).toHaveBeenCalledWith("claude");
    });

    it("counts only installed agents the assistant supports", async () => {
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      setCliAvailability({ claude: "ready", codex: "missing", gemini: "ready" });

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");

      expect(container.textContent).toContain(SOLE_COPY);
    });

    it("keeps the can't-start copy with several installed agents", async () => {
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      setCliAvailability({ claude: "ready", codex: "installed" });

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");

      expect(container.textContent).toContain(BLOCKER_COPY);
      expect(container.textContent).not.toContain("the only installed agent");
    });

    it("keeps the can't-start copy with no installed agent", async () => {
      setCliAvailability({ claude: "missing" });

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");

      expect(container.textContent).toContain(BLOCKER_COPY);
      expect(container.textContent).not.toContain("the only installed agent");
    });

    it("names no agent before CLI detection has real data", async () => {
      setCliAvailability({ claude: "ready" }, false);

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");

      expect(container.textContent).toContain(BLOCKER_COPY);
      expect(container.textContent).not.toContain("the only installed agent");
    });

    it("lets a saved agent win over the only installed one", async () => {
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      helpPanelState.preferredAgentId = "codex";
      setCliAvailability({ claude: "ready", codex: "missing" });

      const { container } = renderTab();
      await waitForContent(container, "Bypass Codex approvals and sandbox");

      expect(container.textContent).toContain("The CLI that runs the assistant in the dock");
      expect(container.textContent).not.toContain("the only installed agent");
    });

    it("offers the bypass toggle for the agent a new session starts on", async () => {
      setCliAvailability({ claude: "ready" });

      const { container } = renderTab();

      await waitForContent(container, "Bypass Claude permission prompts");
    });

    function mockClaudeAndCodexCatalogs() {
      window.electron.agentCapabilities.getResolvedModelList = vi
        .fn()
        .mockImplementation((agentId: string) =>
          Promise.resolve({
            agentId,
            models:
              agentId === "codex"
                ? [
                    { id: "gpt-6-astra", name: "GPT-6 Astra", shortLabel: "Astra" },
                    { id: "gpt-6-luna", name: "GPT-6 Luna", shortLabel: "Luna" },
                  ]
                : [
                    { id: "opus", name: "Opus", shortLabel: "Opus" },
                    { id: "sonnet", name: "Sonnet", shortLabel: "Sonnet" },
                  ],
            contextWindow: null,
            source: "merged",
          })
        );
    }

    function agentOptionMarks(container: HTMLElement): Record<string, string | null> {
      return Object.fromEntries(
        Array.from(agentSelect(container).options)
          .filter((option) => option.value !== "")
          .map((option) => [option.value, option.getAttribute("data-description")])
      );
    }

    describe("uninstalled agents (#16929)", () => {
      const BANNER = "assistant-agent-not-installed-banner";

      it("marks each supported agent whose CLI isn't installed", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex", "antigravity"]);
        setCliAvailability({ claude: "ready", codex: "missing", antigravity: "blocked" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(agentOptionMarks(container)).toEqual({
          claude: null,
          codex: "Not installed",
          antigravity: null,
        });
      });

      it("marks nothing before CLI detection has real data", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        setCliAvailability({ claude: "ready", codex: "missing" }, false);

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(agentOptionMarks(container)).toEqual({ claude: null, codex: null });
      });

      it("marks nothing from the startup cache alone", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        setCliAvailability({ claude: "ready", codex: "missing" }, true, false);

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(agentOptionMarks(container)).toEqual({ claude: null, codex: null });
      });

      it("marks and warns once this view's own probe confirms the cached answer", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        helpPanelState.hostAssistantAgentId = "codex";
        helpPanelState.preferredAgentId = "codex";
        setCliAvailability({ claude: "ready", codex: "missing" }, true, false);

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");
        expect(agentOptionMarks(container)).toEqual({ claude: null, codex: null });
        expect(screen.queryByTestId("assistant-agent-not-installed-banner")).toBeNull();

        // The probe agrees with the cache, so only its timestamp lands; the store
        // then resolves the missing built-in away from the launch target.
        act(() => {
          helpPanelState.preferredAgentId = null;
          helpPanelState.droppedPreferredAgentId = "codex";
          useCliAvailabilityStore.setState({ lastCheckedAt: 1 });
        });

        await waitFor(() =>
          expect(agentOptionMarks(container)).toEqual({ claude: null, codex: "Not installed" })
        );
        expect(
          (await screen.findByTestId("assistant-agent-not-installed-banner")).textContent
        ).toContain("Codex isn't installed");
        expect(screen.queryByTestId("assistant-dropped-agent-banner")).toBeNull();
      });

      it("re-reads the supported agents and their marks when availability reloads", async () => {
        setCliAvailability({ claude: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");
        expect(agentOptionMarks(container)).toEqual({ claude: "Not installed" });

        // Reload configuration adds a backend and installs Claude.
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "byoa"]);
        setCliAvailability({ claude: "ready", byoa: "missing" });

        await waitFor(() =>
          expect(agentOptionMarks(container)).toEqual({ claude: null, byoa: "Not installed" })
        );
      });

      it("keeps an uninstalled agent choosable", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        setCliAvailability({ claude: "ready", codex: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");
        const codex = Array.from(agentSelect(container).options).find((o) => o.value === "codex");
        expect(codex?.getAttribute("data-description")).toBe("Not installed");
        expect(codex?.disabled).toBe(false);
        fireEvent.change(agentSelect(container), { target: { value: "codex" } });

        expect(helpPanelState.setPreferredAgent).toHaveBeenCalledWith("codex");
      });

      // The store's shape once it has checked a saved built-in against availability.
      function saveMissingBuiltIn(agentId: string) {
        helpPanelState.hostAssistantAgentId = agentId;
        helpPanelState.preferredAgentId = null;
        helpPanelState.droppedPreferredAgentId = agentId;
      }

      it("warns when the saved agent isn't installed and opens that agent's settings", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        saveMissingBuiltIn("codex");
        setCliAvailability({ claude: "ready", codex: "missing" });
        const dispatch = vi.spyOn(actionService, "dispatch");

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        const banner = await screen.findByTestId(BANNER);
        expect(banner.textContent).toContain("Codex isn't installed");
        expect(banner.textContent).toContain("couldn't find its CLI on this machine");
        expect(banner.textContent).toContain("choose an installed agent above");
        // It replaces the notice that would say Codex was removed.
        expect(screen.queryByTestId("assistant-dropped-agent-banner")).toBeNull();
        fireEvent.click(within(banner).getByRole("button", { name: "Open agent settings" }));

        expect(dispatch).toHaveBeenCalledWith(
          "app.settings.openTab",
          { tab: "agents", subtab: "codex" },
          { source: "user" }
        );
      });

      it("stays after the dropped-agent notice was dismissed", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        saveMissingBuiltIn("codex");
        helpPanelState.droppedPreferredAgentId = null;
        setCliAvailability({ claude: "ready", codex: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect((await screen.findByTestId(BANNER)).textContent).toContain("Codex isn't installed");
      });

      it("warns about an agent just chosen, before the store checks it", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        helpPanelState.hostAssistantAgentId = "codex";
        helpPanelState.preferredAgentId = "codex";
        setCliAvailability({ claude: "ready", codex: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect((await screen.findByTestId(BANNER)).textContent).toContain("Codex isn't installed");
      });

      it("warns about a saved user-defined agent the dock still launches", async () => {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "byoa"]);
        helpPanelState.hostAssistantAgentId = "byoa";
        helpPanelState.preferredAgentId = "byoa";
        setCliAvailability({ claude: "ready", byoa: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect((await screen.findByTestId(BANNER)).textContent).toContain("BYOA isn't installed");
      });

      it("names the host the CLI is missing from", async () => {
        remoteWindow.hostName = "studio";
        saveMissingBuiltIn("claude");
        setCliAvailability({ claude: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect((await screen.findByTestId(BANNER)).textContent).toContain(
          "couldn't find its CLI on studio"
        );
      });

      it("keeps the dropped-agent notice for a saved agent the assistant no longer supports", async () => {
        saveMissingBuiltIn("gemini");
        setCliAvailability({ claude: "ready", gemini: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(screen.queryByTestId(BANNER)).toBeNull();
        expect((await screen.findByTestId("assistant-dropped-agent-banner")).textContent).toContain(
          "Gemini is no longer available"
        );
      });

      it("doesn't suggest another agent when none is installed", async () => {
        saveMissingBuiltIn("claude");
        setCliAvailability({ claude: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        const banner = await screen.findByTestId(BANNER);
        expect(banner.textContent).toContain("Claude Code isn't installed");
        expect(banner.textContent).not.toContain("choose an installed agent");
      });

      it("doesn't warn while the saved agent is installed", async () => {
        helpPanelState.hostAssistantAgentId = "claude";
        helpPanelState.preferredAgentId = "claude";
        setCliAvailability({ claude: "blocked" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(screen.queryByTestId(BANNER)).toBeNull();
      });

      it("doesn't warn before CLI detection has real data", async () => {
        helpPanelState.hostAssistantAgentId = "claude";
        helpPanelState.preferredAgentId = "claude";
        setCliAvailability({ claude: "missing" }, false);

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(screen.queryByTestId(BANNER)).toBeNull();
      });

      it("doesn't warn from the startup cache alone", async () => {
        helpPanelState.hostAssistantAgentId = "claude";
        helpPanelState.preferredAgentId = "claude";
        setCliAvailability({ claude: "missing" }, true, false);

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(screen.queryByTestId(BANNER)).toBeNull();
      });

      it("doesn't warn about an agent nobody saved", async () => {
        setCliAvailability({ claude: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");

        expect(screen.queryByTestId(BANNER)).toBeNull();
      });

      it("clears the warning once availability reloads with the agent installed", async () => {
        helpPanelState.hostAssistantAgentId = "claude";
        helpPanelState.preferredAgentId = "claude";
        setCliAvailability({ claude: "missing" });

        const { container } = renderTab();
        await waitForContent(container, "Search documentation");
        await screen.findByTestId(BANNER);

        setCliAvailability({ claude: "ready" });

        await waitFor(() => expect(screen.queryByTestId(BANNER)).toBeNull());
      });
    });

    it("names whichever agent is the only one installed", async () => {
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      setCliAvailability({ claude: "missing", codex: "ready" });

      const { container } = renderTab();
      await waitForContent(container, "Bypass Codex approvals and sandbox");

      expect(container.textContent).toContain(
        "Using Codex, the only installed agent the assistant supports"
      );
      expect(container.textContent).not.toContain("Bypass Claude");
      expect(container.textContent).toContain("Codex's skip permission prompts setting");
    });

    it("writes a model change to that agent's entry without saving it as the agent", async () => {
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      mockClaudeAndCodexCatalogs();
      setCliAvailability({ claude: "missing", codex: "ready" });

      renderTab();
      const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe("__default__"));
      fireEvent.change(select, { target: { value: "gpt-6-astra" } });

      await waitFor(() =>
        expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
          modelIds: { codex: "gpt-6-astra" },
        })
      );
      expect(helpPanelState.setPreferredAgent).not.toHaveBeenCalled();
    });

    it("resets that agent's saved model without saving it as the agent", async () => {
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: false,
          auditRetention: 7,
          modelIds: { claude: "sonnet" },
          customArgs: "",
        }),
      });
      mockClaudeAndCodexCatalogs();
      setCliAvailability({ claude: "ready" });

      renderTab();
      fireEvent.click(await screen.findByLabelText("Reset Model to default"));

      await waitFor(() =>
        expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
          modelIds: { claude: null },
        })
      );
      expect(helpPanelState.setPreferredAgent).not.toHaveBeenCalled();
    });

    describe("Daintree confirmations", () => {
      afterEach(() => {
        useAgentSettingsStore.setState({ settings: null });
      });

      it("follows the only installed agent's own skip setting and links to its settings", async () => {
        useAgentSettingsStore.setState({
          settings: {
            ...DEFAULT_AGENT_SETTINGS,
            agents: { ...DEFAULT_AGENT_SETTINGS.agents, claude: { dangerousMode: "on" } },
            globalSkipPermissions: false,
          },
        });
        setCliAvailability({ claude: "ready" });
        const dispatch = vi.spyOn(actionService, "dispatch");

        const { container } = renderTab();
        await waitForContent(container, "Daintree confirmations");

        expect(container.textContent).toContain(
          "By default it follows Claude Code's skip permission prompts setting, which is on, set on Claude Code."
        );
        expect(container.textContent).not.toContain("With no agent chosen");
        const link = Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent === "Claude Code's skip permission prompts setting"
        );
        if (!link) throw new Error("expected the agent settings link");
        fireEvent.click(link);
        expect(dispatch).toHaveBeenCalledWith(
          "app.settings.openTab",
          { tab: "agents", subtab: "claude" },
          { source: "user" }
        );
        dispatch.mockRestore();
      });
    });

    it("probes the version of the agent a new session starts on", async () => {
      setCliAvailability({ claude: "ready" });

      const { container } = renderTab();
      await waitForContent(container, "Search documentation");

      expect(window.electron.system.getAgentVersion).toHaveBeenCalledWith("claude");
    });

    it("drops the agent-specific settings when a second agent is installed", async () => {
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      setCliAvailability({ claude: "ready" });

      const { container } = renderTab();
      await waitForContent(container, "Bypass Claude permission prompts");

      setCliAvailability({ claude: "ready", codex: "ready" });

      await waitFor(() => expect(container.textContent).toContain(BLOCKER_COPY));
      expect(container.textContent).not.toContain("Bypass Claude permission prompts");
      expect(helpPanelState.setPreferredAgent).not.toHaveBeenCalled();
    });
  });

  it("renders exactly the model catalog the resolver returns", async () => {
    helpPanelState.preferredAgentId = "claude";
    window.electron.agentCapabilities.getResolvedModelList = vi.fn().mockResolvedValue({
      agentId: "claude",
      models: [
        { id: "opus", name: "Opus", shortLabel: "Opus" },
        { id: "sonnet", name: "Sonnet", shortLabel: "Sonnet" },
      ],
      contextWindow: 200_000,
      source: "merged",
    });

    render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    const select = await screen.findByLabelText("Model");
    const options = Array.from(select.querySelectorAll("option")).map((o) => o.textContent);
    expect(options).toEqual(["Default (CLI default)", "Opus", "Sonnet"]);
  });

  describe("assistant model default", () => {
    function mockClaudeCatalog() {
      window.electron.agentCapabilities.getResolvedModelList = vi.fn().mockResolvedValue({
        agentId: "claude",
        models: [
          { id: "opus", name: "Opus", shortLabel: "Opus" },
          { id: "sonnet", name: "Sonnet", shortLabel: "Sonnet" },
        ],
        contextWindow: 200_000,
        source: "merged",
      });
    }

    async function renderModelSelect(modelId: string | null) {
      helpPanelState.preferredAgentId = "claude";
      installApi({
        getSettings: vi.fn().mockResolvedValue({
          docSearch: true,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: false,
          auditRetention: 7,
          modelIds: modelId === null ? {} : { claude: modelId },
          customArgs: "",
        }),
      });
      mockClaudeCatalog();
      render(
        <SettingsValidationProvider>
          <DaintreeAssistantSettingsTab />
        </SettingsValidationProvider>
      );
      return (await screen.findByLabelText("Model")) as HTMLSelectElement;
    }

    it("shows the CLI default when nothing is saved", async () => {
      const select = await renderModelSelect(null);
      await waitFor(() => expect(select.value).toBe("__default__"));
    });

    it("keeps an explicit CLI-default choice", async () => {
      const select = await renderModelSelect("");
      await waitFor(() => expect(select.value).toBe("__default__"));
    });

    it("stores CLI default as an empty string and a picked model as that model", async () => {
      const select = await renderModelSelect("opus");
      await waitFor(() => expect(select.value).toBe("opus"));

      fireEvent.change(select, { target: { value: "__default__" } });
      await waitFor(() =>
        expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
          modelIds: { claude: "" },
        })
      );

      fireEvent.change(select, { target: { value: "sonnet" } });
      await waitFor(() =>
        expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
          modelIds: { claude: "sonnet" },
        })
      );
    });

    describe("per-agent model (#12872)", () => {
      function mockCatalogs() {
        window.electron.agentCapabilities.getResolvedModelList = vi
          .fn()
          .mockImplementation((agentId: string) =>
            Promise.resolve(
              agentId === "codex"
                ? {
                    agentId: "codex",
                    models: [
                      { id: "gpt-6-astra", name: "GPT-6 Astra", shortLabel: "Astra" },
                      { id: "gpt-6-luna", name: "GPT-6 Luna", shortLabel: "Luna" },
                    ],
                    modelUpgrades: { "gpt-5.6-luna": "gpt-6-luna" },
                    contextWindow: null,
                    source: "merged",
                  }
                : {
                    agentId: "claude",
                    models: [
                      { id: "opus", name: "Opus", shortLabel: "Opus" },
                      { id: "sonnet", name: "Sonnet", shortLabel: "Sonnet" },
                    ],
                    contextWindow: 200_000,
                    source: "merged",
                  }
            )
          );
      }

      function renderWith(
        preferredAgentId: string,
        modelIds: Record<string, string>,
        options: { emptyCatalogs?: boolean } = {}
      ) {
        mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
        helpPanelState.preferredAgentId = preferredAgentId;
        helpPanelState.setPreferredAgent = vi.fn((id: string | null) => {
          helpPanelState.preferredAgentId = id;
        });
        installApi({
          getSettings: vi.fn().mockResolvedValue({
            docSearch: true,
            daintreeControl: true,
            tier: "core" as const,
            bypassPermissions: false,
            auditRetention: 7,
            modelIds,
            customArgs: "",
          }),
        });
        mockCatalogs();
        if (options.emptyCatalogs) {
          window.electron.agentCapabilities.getResolvedModelList = vi
            .fn()
            .mockImplementation((agentId: string) =>
              Promise.resolve({ agentId, models: [], contextWindow: null, source: "bundled" })
            );
        }
        const tree = () => (
          <SettingsValidationProvider>
            <DaintreeAssistantSettingsTab />
          </SettingsValidationProvider>
        );
        const utils = render(tree());
        return { ...utils, rerenderTree: () => utils.rerender(tree()) };
      }

      function optionValues(select: HTMLSelectElement) {
        return Array.from(select.querySelectorAll("option")).map((o) => o.value);
      }

      it("never shows another agent's saved model as selected or as an option", async () => {
        renderWith("codex", { claude: "opus" });
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("__default__"));
        expect(optionValues(select)).not.toContain("opus");
      });

      it("shows a custom model the catalog doesn't list for the agent it was set on", async () => {
        renderWith("codex", { codex: "my-fork-model", claude: "opus" });
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("my-fork-model"));
        expect(optionValues(select)).toContain("my-fork-model");
        expect(optionValues(select)).not.toContain("opus");
      });

      it("shows a saved model the CLI has retired as the successor it launches as", async () => {
        renderWith("codex", { codex: "gpt-5.6-luna" });
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("gpt-6-luna"));
        expect(optionValues(select)).not.toContain("gpt-5.6-luna");
        expect(window.electron.helpAssistant.setSettings).not.toHaveBeenCalled();
      });

      it("moves a retired saved model onto another pick when the user chooses one", async () => {
        renderWith("codex", { codex: "gpt-5.6-luna" });
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("gpt-6-luna"));

        fireEvent.change(select, { target: { value: "gpt-6-astra" } });

        await waitFor(() =>
          expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
            modelIds: { codex: "gpt-6-astra" },
          })
        );
        await waitFor(() => expect(select.value).toBe("gpt-6-astra"));
      });

      it("keeps a saved model and its reset when the catalog comes back empty", async () => {
        renderWith("codex", { codex: "gpt-6-sol" }, { emptyCatalogs: true });
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("gpt-6-sol"));
        expect(optionValues(select)).toEqual(["__default__", "gpt-6-sol"]);
      });

      it("keeps each agent's choice across a switch away and back", async () => {
        const { rerenderTree } = renderWith("claude", { claude: "opus" });
        let select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("opus"));

        fireEvent.change(screen.getByRole("combobox", { name: "Agent" }), {
          target: { value: "codex" },
        });
        rerenderTree();
        select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("__default__"));

        fireEvent.change(screen.getByRole("combobox", { name: "Agent" }), {
          target: { value: "claude" },
        });
        rerenderTree();
        select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("opus"));

        expect(window.electron.helpAssistant.setSettings).not.toHaveBeenCalled();
      });

      it("writes a model change to the selected agent's entry only", async () => {
        renderWith("codex", { claude: "opus" });
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("__default__"));

        fireEvent.change(select, { target: { value: "gpt-6-astra" } });

        await waitFor(() =>
          expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
            modelIds: { codex: "gpt-6-astra" },
          })
        );
        await waitFor(() => expect(select.value).toBe("gpt-6-astra"));
      });

      it("rolls a failed save back to that agent's previous choice", async () => {
        renderWith("codex", { codex: "gpt-6-astra", claude: "opus" });
        vi.mocked(window.electron.helpAssistant.setSettings).mockRejectedValue(
          new Error("disk full")
        );
        const select = (await screen.findByLabelText("Model")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe("gpt-6-astra"));

        fireEvent.change(select, { target: { value: "__default__" } });

        await waitFor(() =>
          expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
            modelIds: { codex: "" },
          })
        );
        await waitFor(() => expect(select.value).toBe("gpt-6-astra"));
      });
    });
  });

  it("changing the tool set persists tier=full", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Tool set");

    fireEvent.click(screen.getByRole("radio", { name: /^Full/ }));

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        tier: "full",
      });
    });
  });

  it("keeps one sentence of tool-set consequence visible and the full account behind the disclosure", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Tool set");

    expect(container.textContent).toContain(
      "Create worktrees, launch and prompt agents, move, rename or close terminals, and read issues and PRs"
    );
    expect(container.textContent).not.toContain("This covers most orchestration");

    fireEvent.click(screen.getByRole("button", { name: /what this tool set allows/i }));

    expect(container.textContent).toContain("This covers most orchestration");
  });

  // The disclosure header is the only place the size of each set is stated, and
  // `full` is additive — its count has to be the cumulative one with the delta
  // over core beside it, not the addon count alone.
  it("counts the previewed tool set's actions and, for full, how many it adds over core", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Tool set");

    const disclosure = screen.getByRole("button", { name: /what this tool set allows/i });
    expect(disclosure.textContent).toContain(
      `What this tool set allows · ${HELP_TIER_CUMULATIVE.core.length} actions`
    );
    expect(disclosure.textContent).not.toContain("more than core");

    fireEvent.click(screen.getByRole("radio", { name: /^Full/ }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /what this tool set allows/i }).textContent
      ).toContain(
        `What this tool set allows · ${HELP_TIER_CUMULATIVE.full.length} actions (${HELP_TIER_INCREMENTAL.full.length} more than core)`
      );
    });
  });

  it("rotate key opens confirm dialog; confirming calls mcpServer.rotateApiKey", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Rotate MCP key");

    fireEvent.click(screen.getByRole("button", { name: /rotate mcp key/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /rotate api key\?/i })).toBeTruthy();
    });
    expect(window.electron.mcpServer.rotateApiKey).not.toHaveBeenCalled();

    const confirmButton = screen.getByRole("button", {
      name: /^rotate key$/i,
    }) as HTMLButtonElement;
    // Rotation is recoverable (#10547): no typed-name gate, button is live immediately.
    expect(confirmButton.hasAttribute("aria-disabled")).toBe(false);
    expect(screen.queryByLabelText(/^Type .* to confirm$/i)).toBeNull();

    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(window.electron.mcpServer.rotateApiKey).toHaveBeenCalledTimes(1);
    });
  });

  it("disables the Rotate MCP key button when the API key has not loaded yet", async () => {
    installApi(
      {},
      {
        getStatus: vi.fn().mockResolvedValue({
          enabled: true,
          port: 45454,
          configuredPort: 45454,
          apiKey: "",
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Rotate MCP key");

    const button = screen.getByRole("button", { name: /rotate mcp key/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.click(button);
    expect(screen.queryByRole("heading", { name: /rotate api key\?/i })).toBeNull();
  });

  it("does not expose the full API key in the rotate dialog body", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Rotate MCP key");

    fireEvent.click(screen.getByRole("button", { name: /rotate mcp key/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /rotate api key\?/i })).toBeTruthy();
    });

    const dialogText = document.body.textContent ?? "";
    // The rotate dialog no longer echoes the key suffix (#10547 dropped the typed-name
    // gate), so neither the full key nor any fragment of it appears in the dialog body.
    expect(dialogText).not.toContain("dnt-key-abc");
    expect(dialogText).toContain("The current key will be invalidated immediately");
  });

  it("rotate key dialog can be canceled without rotating", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Rotate MCP key");

    fireEvent.click(screen.getByRole("button", { name: /rotate mcp key/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /rotate api key\?/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: /rotate api key\?/i })).toBeNull();
    });
    expect(window.electron.mcpServer.rotateApiKey).not.toHaveBeenCalled();
  });

  it("copy MCP config writes the snippet to the clipboard and shows confirmation", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Copy MCP config");

    fireEvent.click(screen.getByRole("button", { name: /copy mcp config/i }));

    await waitFor(() => {
      expect(window.electron.mcpServer.getConfigSnippet).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith('{ "url": "http://127.0.0.1:45454/mcp" }');
    });
    await waitForContent(container, "Copied");
  });

  it("hides connection details and shows guidance when MCP is disabled", async () => {
    installApi(
      {},
      {
        getStatus: vi.fn().mockResolvedValue({
          enabled: false,
          port: null,
          configuredPort: null,
          apiKey: "",
        }),
        getRuntimeState: vi.fn().mockResolvedValue({
          enabled: false,
          state: "disabled",
          port: null,
          lastError: null,
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "MCP server is off");

    expect(screen.queryByRole("button", { name: /rotate mcp key/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /copy mcp config/i })).toBeNull();
    expect(screen.getByRole("button", { name: /open mcp server settings/i })).toBeTruthy();
  });

  it("always discloses the local server in the Daintree control description, whichever way the switch is set", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Daintree control");

    // daintreeControl defaults to true in the mocked settings.
    expect(container.textContent).toContain("which listens on 127.0.0.1");

    fireEvent.click(screen.getByLabelText("Allow the assistant to call Daintree control tools"));

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        daintreeControl: false,
      });
    });
    expect(container.textContent).toContain("which listens on 127.0.0.1");
  });

  it("surfaces the runtime error and a recovery link when the MCP server failed to start", async () => {
    installApi(
      {},
      {
        getRuntimeState: vi.fn().mockResolvedValue({
          enabled: true,
          state: "failed",
          port: null,
          lastError: "EADDRINUSE: port 45454 already in use",
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "MCP server failed to start");

    expect(container.textContent).toContain("EADDRINUSE: port 45454 already in use");
    expect(screen.getByRole("button", { name: /open mcp server settings/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /copy mcp config/i })).toBeNull();
  });

  it("renders the starting state without connection actions", async () => {
    installApi(
      {},
      {
        getRuntimeState: vi.fn().mockResolvedValue({
          enabled: true,
          state: "starting",
          port: null,
          lastError: null,
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Server is starting…");

    expect(screen.queryByRole("button", { name: /copy mcp config/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /rotate mcp key/i })).toBeNull();
  });

  it("still surfaces the failed runtime state when getStatus fails", async () => {
    installApi(
      {},
      {
        getStatus: vi.fn().mockRejectedValue(new Error("ipc down")),
        getRuntimeState: vi.fn().mockResolvedValue({
          enabled: true,
          state: "failed",
          port: null,
          lastError: "EADDRINUSE: port 45454 already in use",
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "MCP server failed to start");

    expect(container.textContent).not.toContain("Couldn't load MCP status");
    expect(screen.getByRole("button", { name: /open mcp server settings/i })).toBeTruthy();
  });

  it("renders the failed fallback copy when lastError is null", async () => {
    installApi(
      {},
      {
        getRuntimeState: vi.fn().mockResolvedValue({
          enabled: true,
          state: "failed",
          port: null,
          lastError: null,
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Check the MCP server tab for details");
  });

  it("lists Codex in the agent dropdown when it passes the assistant gate", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");

    const select = container.querySelector("select[aria-label='Agent']");
    expect(select).toBeInstanceOf(HTMLSelectElement);
    if (!(select instanceof HTMLSelectElement)) throw new Error("select not found");
    const labels = Array.from(select.options).map((o) => o.textContent ?? "");
    expect(labels).toContain("Claude Code");
    expect(labels).toContain("Codex");
  });

  it("hides Codex from the dropdown when only Claude passes the assistant gate", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");

    const select = container.querySelector("select[aria-label='Agent']");
    expect(select).toBeInstanceOf(HTMLSelectElement);
    if (!(select instanceof HTMLSelectElement)) throw new Error("select not found");
    const labels = Array.from(select.options).map((o) => o.textContent ?? "");
    expect(labels).toContain("Claude Code");
    expect(labels).not.toContain("Codex");
  });

  // A failed catalog read is not "this agent has no models": hiding the row would hide
  // a saved model override along with the way to recover.
  it("keeps the Model row with Retry when the model catalog fails to load", async () => {
    helpPanelState.preferredAgentId = "claude";
    const getResolvedModelList = vi
      .fn()
      .mockRejectedValueOnce(new Error("catalog down"))
      .mockResolvedValue({
        agentId: "claude",
        models: [{ id: "opus", name: "Opus", shortLabel: "Opus" }],
        contextWindow: 200_000,
        source: "merged",
      });
    window.electron.agentCapabilities.getResolvedModelList = getResolvedModelList;

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Couldn't load this agent's models");
    expect(screen.getByLabelText("Model")).toBeTruthy();

    // The select stub wraps its row in a <label>, which renames nested buttons; find by text.
    fireEvent.click(screen.getByText("Retry").closest("button")!);

    await waitFor(() => expect(getResolvedModelList).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(container.textContent).not.toContain("Couldn't load this agent's models")
    );
  });

  it("does not render a Preferred model section", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");

    expect(container.textContent).not.toContain("Preferred model");
    expect(screen.queryByLabelText("Model")).toBeNull();
  });

  // Until the saved values arrive the switches show defaults; a click then would
  // overwrite a real setting with one the user never saw. Retry has to recover.
  it("keeps settings inert after a failed load, and Retry brings them back", async () => {
    let resolveRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((r) => {
      resolveRetry = r;
    });
    const loaded = {
      docSearch: false,
      daintreeControl: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
      customArgs: "",
    };
    const getSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error("EACCES: permission denied"))
      .mockImplementation(() => retryGate.then(() => loaded));
    installApi({ getSettings });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Couldn't load assistant settings");

    const toggle = screen.getByRole("switch", { name: "Search documentation" });
    expect(toggle.hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    // While the retry is in flight the defaults are still on screen, so they stay inert.
    await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(2));
    expect(toggle.hasAttribute("disabled")).toBe(true);
    resolveRetry?.();

    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
      expect(toggle.getAttribute("data-state")).toBe("unchecked");
    });
    expect(container.textContent).not.toContain("Couldn't load assistant settings");
  });

  it("keeps settings visible when MCP status load fails", async () => {
    installApi(
      {
        getSettings: vi.fn().mockResolvedValue({
          docSearch: false,
          daintreeControl: true,
          tier: "core" as const,
          bypassPermissions: false,
          auditRetention: 7,
        }),
      },
      { getStatus: vi.fn().mockRejectedValue(new Error("ipc down")) }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Couldn't load MCP status");

    await waitFor(() => {
      const docSearchToggle = screen.getByRole("switch", {
        name: "Search documentation",
      });
      expect(docSearchToggle.getAttribute("data-state")).toBe("unchecked");
    });
  });

  it("rolls a rejected save back and offers Retry on the affected group until a save lands", async () => {
    const setSettings = vi.fn().mockRejectedValueOnce(new Error("disk full"));
    setSettings.mockResolvedValue(undefined);
    installApi({ setSettings });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");

    const toggle = screen.getByRole("switch", { name: "Search documentation" });
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    expect(toggle.getAttribute("data-state")).toBe("checked");
    fireEvent.click(toggle);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't save that change");
    // Rolled back: the switch shows the persisted value, not the attempted one.
    expect(
      screen.getByRole("switch", { name: "Search documentation" }).getAttribute("data-state")
    ).toBe("checked");
    // Inline on the Behavior group, ahead of its switches — not at the page bottom.
    const behaviorSwitch = screen.getByRole("switch", { name: "Search documentation" });
    expect(
      alert.compareDocumentPosition(behaviorSwitch) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      alert.compareDocumentPosition(screen.getByLabelText("Tool set")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledTimes(2);
    });
    expect(setSettings).toHaveBeenLastCalledWith({ docSearch: false });
    await waitFor(() => {
      expect(screen.queryByText("Couldn't save that change")).toBeNull();
    });
    expect(
      screen.getByRole("switch", { name: "Search documentation" }).getAttribute("data-state")
    ).toBe("unchecked");
  });

  it("clears a group's save error when a later save in that group succeeds", async () => {
    const setSettings = vi.fn().mockRejectedValueOnce(new Error("disk full"));
    setSettings.mockResolvedValue(undefined);
    installApi({ setSettings });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Search documentation");
    const toggle = screen.getByRole("switch", { name: "Search documentation" });
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(toggle);
    await screen.findByText("Couldn't save that change");

    fireEvent.click(screen.getByRole("switch", { name: /Daintree control/ }));
    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith({ daintreeControl: false });
    });
    await waitFor(() => {
      expect(screen.queryByText("Couldn't save that change")).toBeNull();
    });
  });

  it("marks bypass permissions modified away from its default, and resets it", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude"]);
    helpPanelState.preferredAgentId = "claude";
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: true,
        auditRetention: 7,
        modelIds: {},
        customArgs: "",
        idleHibernateMinutes: 5,
      }),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Bypass Claude permission prompts");

    fireEvent.click(
      await screen.findByLabelText("Reset Bypass Claude permission prompts to default")
    );
    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        bypassPermissions: false,
      });
    });
    await waitFor(() => {
      expect(
        screen.queryByLabelText("Reset Bypass Claude permission prompts to default")
      ).toBeNull();
    });
  });

  it("does not flash 'Copied' when clipboard.writeText rejects", async () => {
    writeText.mockRejectedValueOnce(new Error("permission denied"));

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Copy MCP config");

    fireEvent.click(screen.getByRole("button", { name: /copy mcp config/i }));

    await waitFor(() => {
      expect(window.electron.mcpServer.getConfigSnippet).toHaveBeenCalled();
    });
    expect(container.textContent).not.toContain("Copied");
  });

  it("does not call setEnabled when toggling Daintree control off", async () => {
    const setEnabled = vi.fn();
    installApi({}, { setEnabled });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Daintree control");

    fireEvent.click(screen.getByLabelText("Allow the assistant to call Daintree control tools"));

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        daintreeControl: false,
      });
    });
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it("audit retention select offers off / 7 / 30 day options and persists changes", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Audit log retention");

    const group = screen.getByRole("radiogroup", { name: "Audit log retention" });
    const optionLabels = within(group)
      .getAllByRole("radio")
      .map((o) => o.textContent);
    expect(optionLabels).toEqual(["7 days", "30 days", "Off"]);

    fireEvent.click(within(group).getByRole("radio", { name: "30 days" }));

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        auditRetention: 30,
      });
    });
  });

  it("shows the dropped-agent banner when a persisted agent was dropped", async () => {
    helpPanelState.droppedPreferredAgentId = "claude";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Agent");

    const banner = await screen.findByTestId("assistant-dropped-agent-banner");
    expect(banner.textContent).toContain("Claude Code is no longer available");
  });

  it("hides the dropped-agent banner when nothing was dropped", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Agent");

    expect(screen.queryByTestId("assistant-dropped-agent-banner")).toBeNull();
  });

  it("dismissing the dropped-agent banner calls clearDroppedPreferredAgent", async () => {
    helpPanelState.droppedPreferredAgentId = "claude";

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Agent");

    const banner = await screen.findByTestId("assistant-dropped-agent-banner");
    expect(within(banner).queryByRole("button", { name: "Dismiss" })).toBeNull();
    const dismiss = within(banner).getByRole("button", { name: "Dismiss removed agent notice" });
    // Callout's dismiss slot is a direct child of the root; the action slot sits a row deeper.
    expect(dismiss.parentElement?.parentElement).toBe(banner);
    fireEvent.click(dismiss);

    expect(helpPanelState.clearDroppedPreferredAgent).toHaveBeenCalledTimes(1);
  });

  it("warns when the selected agent's CLI is older than the assistant minimum", async () => {
    helpPanelState.preferredAgentId = "claude";
    installApi(
      {},
      {},
      {
        getAgentVersion: vi.fn().mockResolvedValue({
          agentId: "claude",
          installedVersion: "1.0.0",
          latestVersion: null,
          updateAvailable: false,
          lastChecked: null,
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Agent");

    const banner = await screen.findByTestId("assistant-version-warning-banner");
    expect(banner.textContent).toContain("Claude Code needs an update");
    expect(banner.textContent).toContain("2.0.0");
    expect(banner.textContent).toContain("1.0.0");
    expect(window.electron.system.getAgentVersion).toHaveBeenCalledWith("claude");
  });

  it("opens the outdated agent's own settings from the version warning (#16929)", async () => {
    helpPanelState.hostAssistantAgentId = "claude";
    helpPanelState.preferredAgentId = "claude";
    installApi(
      {},
      {},
      {
        getAgentVersion: vi.fn().mockResolvedValue({
          agentId: "claude",
          installedVersion: "1.0.0",
          latestVersion: null,
          updateAvailable: false,
          lastChecked: null,
        }),
      }
    );
    const dispatch = vi.spyOn(actionService, "dispatch");

    render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    const banner = await screen.findByTestId("assistant-version-warning-banner");
    fireEvent.click(within(banner).getByRole("button", { name: "Open agent settings" }));

    expect(dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "agents", subtab: "claude" },
      { source: "user" }
    );
  });

  it("opens the settings of the only installed agent its version warning names (#16929)", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "antigravity"]);
    useCliAvailabilityStore.setState((state) => ({
      availability: { ...state.availability, claude: "missing", antigravity: "ready" },
      hasRealData: true,
      lastCheckedAt: 1,
    }));
    installApi(
      {},
      {},
      {
        getAgentVersion: vi.fn().mockResolvedValue({
          agentId: "antigravity",
          installedVersion: "0.9.0",
          latestVersion: null,
          updateAvailable: false,
          lastChecked: null,
        }),
      }
    );
    const dispatch = vi.spyOn(actionService, "dispatch");

    render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    const banner = await screen.findByTestId("assistant-version-warning-banner");
    expect(banner.textContent).toContain("Antigravity needs an update");
    fireEvent.click(within(banner).getByRole("button", { name: "Open agent settings" }));

    expect(dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "agents", subtab: "antigravity" },
      { source: "user" }
    );
  });

  it("holds back a version warning read for the agent the assistant moved off (#16929)", async () => {
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    helpPanelState.hostAssistantAgentId = "claude";
    helpPanelState.preferredAgentId = "claude";
    heldVersionWarning.value = {
      agentId: "claude",
      agentName: "Claude Code",
      installed: "1.0.0",
      required: "2.0.0",
    };

    const { rerender } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await screen.findByTestId("assistant-version-warning-banner");

    helpPanelState.hostAssistantAgentId = "codex";
    helpPanelState.preferredAgentId = "codex";
    rerender(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => {
      expect(screen.queryByTestId("assistant-version-warning-banner")).toBeNull();
    });
  });

  it("does not warn when the installed CLI meets the assistant minimum", async () => {
    helpPanelState.preferredAgentId = "claude";
    installApi(
      {},
      {},
      {
        getAgentVersion: vi.fn().mockResolvedValue({
          agentId: "claude",
          installedVersion: "2.5.0",
          latestVersion: null,
          updateAvailable: false,
          lastChecked: null,
        }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Agent");
    await waitFor(() => {
      expect(window.electron.system.getAgentVersion).toHaveBeenCalledWith("claude");
    });

    expect(screen.queryByTestId("assistant-version-warning-banner")).toBeNull();
  });

  it("clears the version warning when switching to an agent with no minimum", async () => {
    helpPanelState.preferredAgentId = "claude";
    installApi(
      {},
      {},
      {
        getAgentVersion: vi.fn().mockResolvedValue({
          agentId: "claude",
          installedVersion: "1.0.0",
          latestVersion: null,
          updateAvailable: false,
          lastChecked: null,
        }),
      }
    );

    const { rerender } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await screen.findByTestId("assistant-version-warning-banner");

    // Codex has no assistantMinVersion in the mock, so the probe effect must
    // clear the prior agent's warning synchronously on switch.
    helpPanelState.preferredAgentId = "codex";
    rerender(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => {
      expect(screen.queryByTestId("assistant-version-warning-banner")).toBeNull();
    });
  });

  it("does not probe versions when no agent is selected", async () => {
    helpPanelState.preferredAgentId = null;

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Agent");

    expect(screen.queryByTestId("assistant-version-warning-banner")).toBeNull();
    expect(window.electron.system.getAgentVersion).not.toHaveBeenCalled();
  });

  it("renders turn-outcome diagnostics in the privacy section after expanding advanced diagnostics", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Advanced diagnostics");

    // Diagnostics are collapsed by default — the turn-outcome block is unmounted
    // until the disclosure is opened.
    expect(container.textContent).not.toContain("Clear turn outcomes");

    fireEvent.click(screen.getByRole("button", { name: "Advanced diagnostics" }));

    await waitForContent(container, "Clear turn outcomes");
  });

  it("toggling the recording switch off calls setAuditEnabled(false) and leaves the subtitle static", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Capture audit log");

    // The toggle is disabled until getAuditConfig resolves (auditLoading) so the
    // late config fulfillment can't clobber a user toggle — wait for it to enable.
    const toggle = screen.getByLabelText("Capture audit log");
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(window.electron.mcpServer.setAuditEnabled).toHaveBeenCalledWith(false);
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Capture audit log").getAttribute("aria-checked")).toBe("false");
    });
    expect(container.textContent).toContain(
      "Record every Daintree action the assistant dispatches"
    );
  });

  it("surfaces an inline error when setAuditEnabled rejects, leaving recording on", async () => {
    installApi(
      {},
      {
        setAuditEnabled: vi.fn().mockRejectedValue(new Error("audit ipc failed")),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Capture audit log");

    const toggle = screen.getByLabelText("Capture audit log");
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(toggle);

    await waitForContent(container, "audit ipc failed");
    // Recording state holds at the last known-good value on failure.
    expect(screen.getByLabelText("Capture audit log").getAttribute("aria-checked")).toBe("true");
  });

  // Unread, the switch would show its optimistic "on" as if it were the real setting.
  it("holds the recording switch and offers Retry when the audit config can't be read", async () => {
    const getAuditConfig = vi
      .fn()
      .mockRejectedValueOnce(new Error("ipc down"))
      .mockResolvedValue({ enabled: false, maxRecords: 500 });
    installApi({}, { getAuditConfig });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Couldn't read the audit settings");
    const toggle = screen.getByLabelText("Capture audit log");
    expect(toggle.hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(false);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });
  });

  it("reflects recording-off state loaded from getAuditConfig", async () => {
    installApi(
      {},
      {
        getAuditConfig: vi.fn().mockResolvedValue({ enabled: false, maxRecords: 500 }),
      }
    );

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Capture audit log");

    await waitFor(() => {
      expect(screen.getByLabelText("Capture audit log").getAttribute("aria-checked")).toBe("false");
    });
    expect(container.textContent).toContain(
      "Record every Daintree action the assistant dispatches"
    );
  });

  it("loads customArgs from the IPC settings into the input", async () => {
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: false,
        auditRetention: 7,
        customArgs: "--model sonnet",
      }),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Custom CLI args");

    const input = screen.getByLabelText("Custom CLI args") as HTMLInputElement;
    expect(input.value).toBe("--model sonnet");
  });

  it("persists customArgs via setSettings on input change", async () => {
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Custom CLI args");

    const input = screen.getByLabelText("Custom CLI args") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "--model sonnet" } });

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        customArgs: "--model sonnet",
      });
    });
  });

  it("persists an empty customArgs string when the user clears the input", async () => {
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: false,
        auditRetention: 7,
        customArgs: "--model sonnet",
      }),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Custom CLI args");

    const input = screen.getByLabelText("Custom CLI args") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });

    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        customArgs: "",
      });
    });
  });

  it("keeps a custom args value main refuses in the field with its reason and a Retry (#15576)", async () => {
    const refusal = "Custom CLI args can't contain these characters: ; | & > < $( ${ ` \\";
    installApi({
      getSettings: vi.fn().mockResolvedValue({
        docSearch: true,
        daintreeControl: true,
        tier: "core" as const,
        bypassPermissions: false,
        auditRetention: 7,
        customArgs: "--verbose",
      }),
      setSettings: vi.fn().mockRejectedValueOnce(new Error(refusal)).mockResolvedValue(undefined),
    });

    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );
    await waitForContent(container, "Custom CLI args");
    const input = screen.getByLabelText("Custom CLI args") as HTMLInputElement;
    await waitFor(() => {
      expect(input.value).toBe("--verbose");
      expect(input.disabled).toBe(false);
    });
    // A held close lands on the section that holds this field.
    expect(container.querySelector(`#${ASSISTANT_LAUNCH_SECTION_ID}`)?.contains(input)).toBe(true);

    fireEvent.change(input, { target: { value: "--add-dir C:\\work" } });

    await waitFor(
      () => {
        expect(screen.getByTestId("Custom CLI args-error").textContent).toBe(refusal);
      },
      { timeout: 5000 }
    );
    expect(input.value).toBe("--add-dir C:\\work");
    expect(container.textContent).toContain("Couldn't save custom CLI args");
    expect(container.textContent).not.toContain("is back to its previous value");
    expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.queryByTestId("Custom CLI args-error")).toBeNull();
    });
    expect(container.textContent).not.toContain("Couldn't save custom CLI args");
    expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledTimes(2);
    expect(window.electron.helpAssistant.setSettings).toHaveBeenLastCalledWith({
      customArgs: "--add-dir C:\\work",
    });
    expect(input.value).toBe("--add-dir C:\\work");
  });
});

describe("SessionLiveStatusCard (live help session)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    helpPanelState.preferredAgentId = null;
    helpPanelState.sessionId = "help-1";
    helpPanelState.setPreferredAgent = vi.fn();
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude"]);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    helpPanelState.sessionId = null;
    helpPanelState.agentId = null;
    helpPanelState.globalSelected = false;
  });

  const settingsWithTier = (tier: HelpAssistantTier) => ({
    docSearch: true,
    daintreeControl: true,
    tier,
    bypassPermissions: false,
    auditRetention: 7 as const,
    customArgs: "",
    idleHibernateMinutes: 30 as const,
  });

  it("reports the live tool set as elevated above the configured default", async () => {
    installApi(
      {
        getSettings: vi.fn().mockResolvedValue(settingsWithTier("core")),
        getLiveSessionStatus: vi
          .fn()
          .mockResolvedValue({ connected: true, tier: "full", activeGrants: [] }),
      },
      {}
    );
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => expect(container.textContent).toContain("Live session"), { timeout: 5000 });
    expect(container.textContent).toContain("Running the full tool set");
    expect(container.textContent).toContain("elevated above the configured core default");
  });

  it("reports a live tool set below the configured default without claiming a match", async () => {
    installApi(
      {
        getSettings: vi.fn().mockResolvedValue(settingsWithTier("full")),
        getLiveSessionStatus: vi
          .fn()
          .mockResolvedValue({ connected: true, tier: "core", activeGrants: [] }),
      },
      {}
    );
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => expect(container.textContent).toContain("Live session"), { timeout: 5000 });
    expect(container.textContent).toContain("Running the core tool set");
    expect(container.textContent).toContain("below the configured full default");
    expect(container.textContent).not.toContain("matches the configured default");
  });

  // The equality branch is the one a default (core) assistant session lands on
  // now that agent identity no longer forces the largest set (#11907). The
  // copy was previously unasserted — only the two drift directions were.
  it("reports a live tool set equal to the configured default as a match", async () => {
    installApi(
      {
        getSettings: vi.fn().mockResolvedValue(settingsWithTier("core")),
        getLiveSessionStatus: vi
          .fn()
          .mockResolvedValue({ connected: true, tier: "core", activeGrants: [] }),
      },
      {}
    );
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => expect(container.textContent).toContain("Live session"), { timeout: 5000 });
    expect(container.textContent).toContain("matches the configured default");
    expect(container.textContent).not.toContain("elevated above");
    expect(container.textContent).not.toContain("below the configured");
  });

  it("passes the public help-session id to the live-status bridge call", async () => {
    const getLiveSessionStatus = vi
      .fn()
      .mockResolvedValue({ connected: true, tier: "core", activeGrants: [] });
    installApi(
      { getSettings: vi.fn().mockResolvedValue(settingsWithTier("core")), getLiveSessionStatus },
      {}
    );
    render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => expect(getLiveSessionStatus).toHaveBeenCalledWith({ sessionId: "help-1" }));
  });

  it("names the lane it reads and the agent running it (#14990)", async () => {
    helpPanelState.sessionId = "help-7";
    helpPanelState.agentId = "claude";
    const getLiveSessionStatus = vi
      .fn()
      .mockResolvedValue({ connected: true, tier: "core", activeGrants: [] });
    installApi(
      { getSettings: vi.fn().mockResolvedValue(settingsWithTier("core")), getLiveSessionStatus },
      {}
    );
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => expect(container.textContent).toContain("matches the configured default"));
    expect(
      container.querySelector('[data-testid="assistant-live-session-identity"]')?.textContent
    ).toBe("Project · Session 1 · Claude Code");
    expect(getLiveSessionStatus).toHaveBeenCalledWith({ sessionId: "help-7" });
    expect(getLiveSessionStatus).not.toHaveBeenCalledWith({ sessionId: "help-1" });
  });

  it("never reads the project lane's status while the dock shows Global (#14990)", async () => {
    helpPanelState.globalSelected = true;
    const getLiveSessionStatus = vi
      .fn()
      .mockResolvedValue({ connected: true, tier: "core", activeGrants: [] });
    installApi(
      { getSettings: vi.fn().mockResolvedValue(settingsWithTier("core")), getLiveSessionStatus },
      {},
      {},
      {
        getGlobalAssistantState: vi.fn().mockResolvedValue({
          slot: 0,
          phase: "running",
          pinnedAgentId: null,
          coordinating: false,
          occupied: true,
          generation: 1,
          agentId: "codex",
          terminalId: "g-1",
          attachments: [],
          inputOwner: null,
          inputEpoch: 0,
          subject: {
            hostId: "local",
            scope: { kind: "global" },
            terminalId: "g-1",
            incarnation: 1,
          },
          agentState: null,
        }),
      }
    );
    const { container } = render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

    await waitFor(() => expect(container.textContent).toContain("Running. Its tool set"), {
      timeout: 5000,
    });
    expect(
      container.querySelector('[data-testid="assistant-live-session-identity"]')?.textContent
    ).toBe("Global · Codex");
    expect(getLiveSessionStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Approve grant" })).toBeNull();
  });
});

describe("DaintreeAssistantSettingsTab letting other machines' assistants work here (#13493, #13496)", () => {
  const LABEL = "Let other machines' assistants work here";
  const savedSettings = (acceptRemoteControl: boolean) => ({
    docSearch: true,
    daintreeControl: true,
    runbookSearch: true,
    tier: "core" as const,
    bypassPermissions: false,
    auditRetention: 7 as const,
    modelIds: {},
    customArgs: "",
    idleHibernateMinutes: 5 as const,
    loadGlobalHooksAndServers: false,
    daintreeConfirmations: "inherit" as const,
    acceptRemoteControl,
    coordinatorUsageLimit: "ask" as const,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    helpPanelState.preferredAgentId = null;
    helpPanelState.hostAssistantAgentId = null;
    helpPanelState.droppedPreferredAgentId = null;
    helpPanelState.sessionId = null;
    remoteWindow.hostName = null;
    heldVersionWarning.value = undefined;
    helpPanelState.setPreferredAgent = vi.fn();
    helpPanelState.clearDroppedPreferredAgent = vi.fn();
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude"]);
    remoteHostSupport.supported = true;
    installApi({ getSettings: vi.fn().mockResolvedValue(savedSettings(true)) });
  });

  afterEach(() => {
    remoteHostSupport.supported = true;
  });

  const waitForContent = (container: HTMLElement, text: string) =>
    waitFor(
      () => {
        expect(container.textContent).toContain(text);
      },
      { timeout: 5000 }
    );

  const renderTab = () =>
    render(
      <SettingsValidationProvider>
        <DaintreeAssistantSettingsTab />
      </SettingsValidationProvider>
    );

  it("offers the usage-limit choice only when the host reports it (#18510)", async () => {
    const { container, unmount } = renderTab();
    await waitForContent(container, "When the coordinator hits a usage limit");
    unmount();

    // A host from before the setting would ignore a save of it.
    const { coordinatorUsageLimit: _absent, ...older } = savedSettings(true);
    installApi({ getSettings: vi.fn().mockResolvedValue(older) });
    const second = renderTab();
    await waitForContent(second.container, "Search documentation");
    await waitFor(() => expect(window.electron.helpAssistant.getSettings).toHaveBeenCalled());
    await waitFor(() =>
      expect(second.container.textContent).not.toContain("When the coordinator hits a usage limit")
    );
  });

  it("stays hidden on a machine that can't be a host", async () => {
    remoteHostSupport.supported = false;
    const { container } = renderTab();
    await waitForContent(container, "Search documentation");
    await waitFor(() => expect(window.electron.helpAssistant.getSettings).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: LABEL })).toBeNull();
    expect(screen.queryByRole("group", { name: "Other machines" })).toBeNull();
  });

  it("is the one switch for other machines, shows the saved default as on, and persists turning it off", async () => {
    const { container } = renderTab();
    await waitForContent(container, "Search documentation");
    const group = await screen.findByRole("group", { name: "Other machines" });
    const switches = within(group).getAllByRole("switch");
    expect(switches).toHaveLength(1);
    const toggle = switches[0]!;
    expect(screen.getByRole("switch", { name: LABEL })).toBe(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(window.electron.helpAssistant.setSettings).toHaveBeenCalledWith({
        acceptRemoteControl: false,
      });
    });
  });

  it("shows a saved off as off", async () => {
    installApi({ getSettings: vi.fn().mockResolvedValue(savedSettings(false)) });
    renderTab();
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: LABEL }).getAttribute("aria-checked")).toBe(
        "false"
      );
    });
  });
});
