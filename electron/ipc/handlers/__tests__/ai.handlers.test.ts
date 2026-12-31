import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const ipcMainMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}));

const storeMock = vi.hoisted(() => ({
  get: vi.fn(() => ({ agents: {} })),
  set: vi.fn(),
}));

const getHelpMock = vi.hoisted(() => vi.fn());
const getRegistryMock = vi.hoisted(() => vi.fn(() => ({})));
const addAgentMock = vi.hoisted(() => vi.fn(() => ({ success: true })));
const updateAgentMock = vi.hoisted(() => vi.fn(() => ({ success: true })));
const removeAgentMock = vi.hoisted(() => vi.fn(() => ({ success: true })));
const reloadMock = vi.hoisted(() => vi.fn());
const invalidateStoreValueCacheMock = vi.hoisted(() => vi.fn());
const broadcastToRendererMock = vi.hoisted(() => vi.fn());
const createApplicationMenuMock = vi.hoisted(() => vi.fn());
const eventsEmitMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  ipcMain: ipcMainMock,
}));

vi.mock("../../../store.js", () => ({
  store: storeMock,
  invalidateStoreValueCache: invalidateStoreValueCacheMock,
}));

vi.mock("../../../services/AgentHelpService.js", () => ({
  AgentHelpService: class {
    getHelp = getHelpMock;
  },
}));

vi.mock("../../../services/UserAgentRegistryService.js", () => ({
  UserAgentRegistryService: class {
    getRegistry = getRegistryMock;
    addAgent = addAgentMock;
    updateAgent = updateAgentMock;
    removeAgent = removeAgentMock;
    reload = reloadMock;
  },
}));

vi.mock("../../utils.js", () => ({
  broadcastToRenderer: broadcastToRendererMock,
  typedHandle: (channel: string, handler: unknown) => {
    ipcMainMock.handle(channel, (_e: unknown, ...args: unknown[]) =>
      (handler as (...a: unknown[]) => unknown)(...args)
    );
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleWithContext: (channel: string, handler: unknown) => {
    ipcMainMock.handle(
      channel,
      (event: { sender?: { id?: number } } | null | undefined, ...args: unknown[]) => {
        const ctx = {
          event: event as unknown,
          webContentsId: event?.sender?.id ?? 0,
          senderWindow: null,
          projectId: null,
        };
        return (handler as (...a: unknown[]) => unknown)(ctx, ...args);
      }
    );
    return () => ipcMainMock.removeHandler(channel);
  },
}));

vi.mock("../../../menu.js", () => ({
  createApplicationMenu: createApplicationMenuMock,
}));

import { CHANNELS } from "../../channels.js";
import { registerAiHandlers } from "../ai.js";

function getInvokeHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const call = (ipcMainMock.handle as Mock).mock.calls.find(
    ([registered]) => registered === channel
  );
  if (!call) {
    throw new Error(`No handler registered for channel: ${channel}`);
  }
  return call[1] as (...args: unknown[]) => Promise<unknown>;
}

describe("ai handler payload validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerAiHandlers({} as never);
  });

  it("rejects AGENT_SETTINGS_SET payload with non-string agentType", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    await expect(
      handler(
        {} as never,
        {
          agentType: { bad: true },
          settings: { enabled: true },
        } as never
      )
    ).rejects.toThrow("Invalid agentType");

    expect(storeMock.set).not.toHaveBeenCalled();
  });

  it("rejects AGENT_SETTINGS_SET payload with non-object settings", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    await expect(
      handler(
        {} as never,
        {
          agentType: "claude",
          settings: ["invalid"],
        } as never
      )
    ).rejects.toThrow("Invalid settings object");

    expect(storeMock.set).not.toHaveBeenCalled();
  });

  it("rejects AGENT_SETTINGS_RESET payload with non-string agentType", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);

    await expect(handler({} as never, { bad: true } as never)).rejects.toThrow("Invalid agentType");
  });

  it("rejects USER_AGENT_REGISTRY_UPDATE payload with invalid id/config types", async () => {
    const handler = getInvokeHandler(CHANNELS.USER_AGENT_REGISTRY_UPDATE);

    await expect(
      handler(
        {} as never,
        {
          id: 42,
          config: {},
        } as never
      )
    ).rejects.toThrow("Invalid id");

    await expect(
      handler(
        {} as never,
        {
          id: "custom-agent",
          config: "not-an-object",
        } as never
      )
    ).rejects.toThrow("Invalid config");

    expect(updateAgentMock).not.toHaveBeenCalled();
  });

  it("normalizes malformed stored agent settings in AGENT_SETTINGS_SET", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === "agentSettings") {
        return "corrupted-settings";
      }
      return defaultValue;
    });

    const result = await handler(
      {} as never,
      {
        agentType: "claude",
        settings: { customFlags: "--foo" },
      } as never
    );

    expect(storeMock.set).toHaveBeenCalledWith("agentSettings.agents", {
      claude: {
        customFlags: "--foo",
      },
    });
    expect(result).toEqual(
      expect.objectContaining({
        agents: expect.objectContaining({
          claude: expect.objectContaining({
            customFlags: "--foo",
          }),
        }),
      })
    );
  });

  it("rejects AGENT_SETTINGS_SET_GLOBAL payload that is not a boolean (#10432)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET_GLOBAL);
    await expect(handler({} as never, "true" as never)).rejects.toThrow(
      "Invalid globalSkipPermissions"
    );
    await expect(handler({} as never, 1 as never)).rejects.toThrow("Invalid globalSkipPermissions");
    expect(storeMock.set).not.toHaveBeenCalled();
  });

  it("writes AGENT_SETTINGS_SET_GLOBAL via a dot-path leaf without rewriting the slice (#10432, #6106)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET_GLOBAL);
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === "agentSettings") {
        return { agents: { claude: { dangerousEnabled: true } }, settingsVersion: 1 };
      }
      return defaultValue;
    });

    const result = await handler({} as never, true as never);

    // Dot-path leaf write — never the whole `agentSettings` slice.
    expect(storeMock.set).toHaveBeenCalledWith("agentSettings.globalSkipPermissions", true);
    expect(storeMock.set).not.toHaveBeenCalledWith("agentSettings", expect.anything());
    // Per-agent records are preserved untouched (no dangerousEnabled mutation).
    expect(result).toEqual(
      expect.objectContaining({
        globalSkipPermissions: true,
        agents: { claude: { dangerousEnabled: true } },
      })
    );
  });

  it("rejects AGENT_SETTINGS_SET_RESUME_ON_RESTART values it doesn't know (#13509)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET_RESUME_ON_RESTART);
    for (const value of ["sometimes", true, undefined]) {
      await expect(handler({} as never, value as never)).rejects.toThrow("Invalid resumeOnRestart");
    }
    expect(storeMock.set).not.toHaveBeenCalled();
  });

  it("writes AGENT_SETTINGS_SET_RESUME_ON_RESTART as a leaf, leaving agents untouched (#13509)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET_RESUME_ON_RESTART);
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === "agentSettings") return { agents: { claude: { customFlags: "-v" } } };
      return defaultValue;
    });

    const result = await handler({} as never, "on-focus" as never);

    expect(storeMock.set).toHaveBeenCalledWith("agentSettings.resumeOnRestart", "on-focus");
    expect(storeMock.set).not.toHaveBeenCalledWith("agentSettings", expect.anything());
    expect(result).toEqual(
      expect.objectContaining({
        resumeOnRestart: "on-focus",
        agents: { claude: { customFlags: "-v" } },
      })
    );
  });

  it.each([
    ["a chosen default", { defaultAgent: "codex" }, "codex"],
    ["an explicit clear", { defaultAgent: null }, null],
  ])("keeps %s across a full AGENT_SETTINGS_RESET (#13345)", async (_label, root, expected) => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);
    (storeMock.get as Mock).mockImplementation((key: string) =>
      key === "agentSettings"
        ? { agents: { claude: { customFlags: "--x" } }, globalSkipPermissions: true, ...root }
        : undefined
    );

    const result = (await handler({} as never)) as Record<string, unknown>;

    const written = (storeMock.set as Mock).mock.calls.find(
      ([key]) => key === "agentSettings"
    )?.[1];
    expect(written.defaultAgent).toBe(expected);
    expect(written.globalSkipPermissions).toBe(false);
    expect(result.defaultAgent).toBe(expected);
  });

  it("keeps the plugin bypass history across a full AGENT_SETTINGS_RESET (#16374)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);
    const history = { hermes: [["--yolo"]] };
    (storeMock.get as Mock).mockImplementation((key: string) =>
      key === "agentSettings"
        ? {
            agents: { hermes: { dangerousMode: "on" } },
            globalSkipPermissions: true,
            pluginBypassArgHistory: history,
          }
        : undefined
    );

    await handler({} as never);

    const written = (storeMock.set as Mock).mock.calls.find(
      ([key]) => key === "agentSettings"
    )?.[1];
    expect(written.pluginBypassArgHistory).toEqual(history);
    expect(written.globalSkipPermissions).toBe(false);
    expect(written.agents.hermes).toBeUndefined();
  });

  it("writes no plugin bypass history on a reset that had none (#16374)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);
    (storeMock.get as Mock).mockImplementation((key: string) =>
      key === "agentSettings" ? { agents: {} } : undefined
    );

    await handler({} as never);

    const written = (storeMock.set as Mock).mock.calls.find(
      ([key]) => key === "agentSettings"
    )?.[1];
    expect(Object.hasOwn(written, "pluginBypassArgHistory")).toBe(false);
  });

  it("leaves a never-set default unset on a full AGENT_SETTINGS_RESET (#13345)", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);
    (storeMock.get as Mock).mockImplementation((key: string) =>
      key === "agentSettings" ? { agents: {} } : undefined
    );

    await handler({} as never);

    const written = (storeMock.set as Mock).mock.calls.find(
      ([key]) => key === "agentSettings"
    )?.[1];
    expect(Object.hasOwn(written, "defaultAgent")).toBe(false);
  });

  it("normalizes malformed stored agent settings in AGENT_SETTINGS_RESET", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === "agentSettings") {
        return {
          misc: true,
          agents: 42,
        };
      }
      return defaultValue;
    });

    const result = await handler({} as never, "claude");

    expect(storeMock.set).toHaveBeenCalledWith(
      "agentSettings.agents",
      expect.objectContaining({
        claude: expect.objectContaining({
          dangerousEnabled: false,
        }),
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        misc: true,
        agents: expect.objectContaining({
          claude: expect.objectContaining({
            dangerousEnabled: false,
          }),
        }),
      })
    );
  });

  it("trims AGENT_SETTINGS_SET agentType and blocks reserved values after trimming", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    await expect(
      handler(
        {} as never,
        {
          agentType: " __proto__ ",
          settings: { customFlags: "--x" },
        } as never
      )
    ).rejects.toThrow("reserved key");

    const result = await handler(
      {} as never,
      {
        agentType: " claude ",
        settings: { customFlags: "--verbose" },
      } as never
    );

    expect(storeMock.set).toHaveBeenCalledWith(
      "agentSettings.agents",
      expect.objectContaining({
        claude: expect.objectContaining({
          customFlags: "--verbose",
        }),
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        agents: expect.objectContaining({
          claude: expect.objectContaining({
            customFlags: "--verbose",
          }),
        }),
      })
    );
  });

  it("never persists a toolbar pin into agent settings (#14702)", async () => {
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) =>
      key === "agentSettings"
        ? { agents: { claude: { pinned: true, customFlags: "--old" } } }
        : defaultValue
    );
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    const result = (await handler(
      {} as never,
      { agentType: "claude", settings: { pinned: false, customFlags: "--new" } } as never
    )) as { agents: Record<string, Record<string, unknown>> };

    expect(storeMock.set).toHaveBeenCalledWith("agentSettings.agents", {
      claude: { customFlags: "--new" },
    });
    expect(result.agents.claude).toEqual({ customFlags: "--new" });
  });

  it("saves the default login's name clean, and drops one with nothing left (#17080)", async () => {
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) =>
      key === "agentSettings" ? { agents: { codex: { defaultLoginName: "Work" } } } : defaultValue
    );
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    await handler(
      {} as never,
      { agentType: "codex", settings: { defaultLoginName: "  Home\u0007Lab " } } as never
    );
    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      codex: { defaultLoginName: "Home Lab" },
    });

    await handler({} as never, { agentType: "codex", settings: { defaultLoginName: 7 } } as never);
    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", { codex: {} });

    // One already saved wrong is cleaned by a write that doesn't touch it.
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) =>
      key === "agentSettings"
        ? { agents: { codex: { defaultLoginName: { name: "Work" } } } }
        : defaultValue
    );
    await handler({} as never, { agentType: "codex", settings: { customFlags: "--x" } } as never);
    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      codex: { customFlags: "--x" },
    });
  });

  it("keeps each stored preset's continuation switch for a locked write (#17912)", async () => {
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) =>
      key === "agentSettings"
        ? {
            agents: {
              codex: {
                customPresets: [
                  // An entry an import let through malformed, and one the
                  // sanitiser drops, answer for nothing.
                  { id: "on", name: 7, continueAtLimitReset: false },
                  { id: "on", name: "<bad>", continueAtLimitReset: false },
                  { id: "on", name: "On", continueAtLimitReset: true },
                  { id: "off", name: "Off" },
                  // A later duplicate isn't the one a launch reads.
                  { id: "off", name: "Shadowed", continueAtLimitReset: true },
                ],
              },
            },
          }
        : defaultValue
    );
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    await handler(
      {} as never,
      {
        agentType: "codex",
        lockContinueAtLimitReset: true,
        settings: {
          customPresets: [
            { id: "on", name: "On (renamed)" },
            { id: "off", name: "Off", continueAtLimitReset: true },
            { id: "new", name: "New", continueAtLimitReset: true },
          ],
        },
      } as never
    );

    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      codex: {
        customPresets: [
          { id: "on", name: "On (renamed)", continueAtLimitReset: true },
          { id: "off", name: "Off" },
          { id: "new", name: "New" },
        ],
      },
    });

    // Settings' own editor writes it as given.
    await handler(
      {} as never,
      {
        agentType: "codex",
        settings: { customPresets: [{ id: "off", name: "Off", continueAtLimitReset: true }] },
      } as never
    );
    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      codex: { customPresets: [{ id: "off", name: "Off", continueAtLimitReset: true }] },
    });
  });

  it("keeps each preset's launcher from a writer that may not choose one (#18595)", async () => {
    const launcher = { command: "flynn" };
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) =>
      key === "agentSettings"
        ? {
            agents: {
              codex: {
                customPresets: [{ id: "local", name: "Local", launcher }],
              },
            },
          }
        : defaultValue
    );
    registerAiHandlers({} as never);
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);
    const written = [
      { id: "local", name: "Renamed" },
      { id: "new", name: "New", launcher: { command: "other" } },
    ];

    await handler(
      {} as never,
      {
        agentType: "codex",
        lockContinueAtLimitReset: true,
        settings: { customPresets: written },
      } as never
    );
    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      codex: {
        customPresets: [
          { id: "local", name: "Renamed", launcher },
          { id: "new", name: "New" },
        ],
      },
    });

    await handler(
      {} as never,
      { agentType: "codex", settings: { customPresets: written } } as never
    );
    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      codex: { customPresets: written },
    });
  });

  it("lets no settings write mint, move or drop an endpoint link (#18446)", async () => {
    const link = { endpointId: "gw-1", family: "anthropic-messages" };
    (storeMock.get as Mock).mockImplementation((key: string, defaultValue?: unknown) =>
      key === "agentSettings"
        ? {
            agents: {
              claude: {
                customPresets: [
                  { id: "linked", name: "Gateway", inferenceEndpoint: link },
                  { id: "plain", name: "Plain" },
                ],
              },
            },
          }
        : defaultValue
    );
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET);

    await handler(
      {} as never,
      {
        agentType: "claude",
        settings: {
          customPresets: [
            // Renamed, with its link left out: the link stays.
            { id: "linked", name: "Gateway (renamed)" },
            // A link written onto an ordinary preset is dropped.
            { id: "plain", name: "Plain", inferenceEndpoint: { ...link, endpointId: "gw-2" } },
            { id: "new", name: "New", inferenceEndpoint: link },
          ],
        },
      } as never
    );

    expect(storeMock.set).toHaveBeenLastCalledWith("agentSettings.agents", {
      claude: {
        customPresets: [
          { id: "linked", name: "Gateway (renamed)", inferenceEndpoint: link },
          { id: "plain", name: "Plain" },
          { id: "new", name: "New" },
        ],
      },
    });
  });

  it("trims AGENT_SETTINGS_RESET agentType and blocks reserved values after trimming", async () => {
    const handler = getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET);

    await expect(handler({} as never, " constructor " as never)).rejects.toThrow("reserved key");

    await handler({} as never, " claude ");

    expect(storeMock.set).toHaveBeenCalledWith(
      "agentSettings.agents",
      expect.objectContaining({
        claude: expect.objectContaining({
          dangerousEnabled: false,
        }),
      })
    );
  });
});

describe("APP_RELOAD_CONFIG handler", () => {
  it("reloads the user agent registry, rebuilds menu, emits event, and broadcasts to renderer", async () => {
    const mainWindow = { isDestroyed: () => false } as never;
    const cliAvailabilityService = {} as never;
    const events = { emit: eventsEmitMock } as never;

    vi.clearAllMocks();
    registerAiHandlers({ mainWindow, cliAvailabilityService, events } as never);

    const handler = getInvokeHandler(CHANNELS.APP_RELOAD_CONFIG);
    const result = await handler();

    expect(invalidateStoreValueCacheMock).toHaveBeenCalledTimes(1);
    expect(invalidateStoreValueCacheMock.mock.invocationCallOrder[0]).toBeLessThan(
      reloadMock.mock.invocationCallOrder[0]
    );
    expect(createApplicationMenuMock).toHaveBeenCalledWith(mainWindow, cliAvailabilityService);
    expect(eventsEmitMock).toHaveBeenCalledWith("sys:config:reload");
    expect(broadcastToRendererMock).toHaveBeenCalledWith(CHANNELS.APP_CONFIG_RELOADED);
    expect(result).toEqual({ success: true });
  });

  it("skips menu rebuild when mainWindow is destroyed", async () => {
    const mainWindow = { isDestroyed: () => true } as never;
    const events = { emit: eventsEmitMock } as never;

    vi.clearAllMocks();
    registerAiHandlers({ mainWindow, events } as never);

    const handler = getInvokeHandler(CHANNELS.APP_RELOAD_CONFIG);
    await handler();

    expect(reloadMock).toHaveBeenCalled();
    expect(createApplicationMenuMock).not.toHaveBeenCalled();
    expect(broadcastToRendererMock).toHaveBeenCalled();
  });

  it("skips menu rebuild and event emit when deps are missing", async () => {
    vi.clearAllMocks();
    registerAiHandlers({} as never);

    const handler = getInvokeHandler(CHANNELS.APP_RELOAD_CONFIG);
    const result = await handler();

    expect(reloadMock).toHaveBeenCalled();
    expect(createApplicationMenuMock).not.toHaveBeenCalled();
    expect(eventsEmitMock).not.toHaveBeenCalled();
    expect(broadcastToRendererMock).toHaveBeenCalled();
    expect(result).toEqual({ success: true });
  });
});

describe("agent settings change broadcast (#14700)", () => {
  // A store that keeps what's written, replacing the slice on every write so a
  // payload taken before a write can't pass for one taken after it.
  let slice: Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    slice = { agents: { claude: { customFlags: "--before" } }, globalSkipPermissions: false };
    storeMock.get.mockImplementation(((key: string) =>
      key === "agentSettings" ? slice : undefined) as never);
    storeMock.set.mockImplementation(((key: string, value: unknown) => {
      if (key === "agentSettings") slice = value as Record<string, unknown>;
      else slice = { ...slice, [key.slice("agentSettings.".length)]: value };
    }) as never);
    registerAiHandlers({} as never);
  });

  const writes: Array<[string, string, unknown, Record<string, unknown>]> = [
    [
      "set",
      CHANNELS.AGENT_SETTINGS_SET,
      { agentType: "claude", settings: { customFlags: "--after" } },
      { agents: { claude: { customFlags: "--after" } } },
    ],
    ["setGlobal", CHANNELS.AGENT_SETTINGS_SET_GLOBAL, true, { globalSkipPermissions: true }],
    [
      "setResumeOnRestart",
      CHANNELS.AGENT_SETTINGS_SET_RESUME_ON_RESTART,
      "never",
      { resumeOnRestart: "never" },
    ],
    ["stampVersion", CHANNELS.AGENT_SETTINGS_STAMP_VERSION, 99, { settingsVersion: 99 }],
    ["reset all", CHANNELS.AGENT_SETTINGS_RESET, undefined, {}],
  ];

  it.each(writes)("%s tells every view what was saved", async (_name, channel, arg, expected) => {
    const before = slice;
    await getInvokeHandler(channel)({} as never, arg as never);

    const changed = broadcastToRendererMock.mock.calls.filter(
      ([sent]) => sent === CHANNELS.AGENT_SETTINGS_CHANGED
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]![1]).not.toBe(before);
    expect(changed[0]![1]).toBe(slice);
    expect(changed[0]![1]).toMatchObject(expected);
  });

  it("resetting one agent sends that agent's defaults", async () => {
    await getInvokeHandler(CHANNELS.AGENT_SETTINGS_RESET)({} as never, "claude" as never);

    const [, payload] = broadcastToRendererMock.mock.calls.find(
      ([sent]) => sent === CHANNELS.AGENT_SETTINGS_CHANGED
    )!;
    expect(payload).toBe(slice);
    expect(
      (payload as { agents: Record<string, { customFlags?: string }> }).agents.claude?.customFlags
    ).not.toBe("--before");
  });

  it("stays quiet when nothing was written", async () => {
    slice = { ...slice, settingsVersion: 5 };
    await getInvokeHandler(CHANNELS.AGENT_SETTINGS_STAMP_VERSION)({} as never, 3 as never);
    await expect(
      getInvokeHandler(CHANNELS.AGENT_SETTINGS_SET_GLOBAL)({} as never, "yes" as never)
    ).rejects.toThrow();

    expect(storeMock.set).not.toHaveBeenCalled();
    expect(broadcastToRendererMock).not.toHaveBeenCalled();
  });
});
