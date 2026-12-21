import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

const storeState = vi.hoisted(() => ({
  agentSettings: {} as Record<string, unknown>,
}));
const storeMock = vi.hoisted(() => ({
  get: vi.fn((key: string) => (key === "agentSettings" ? storeState.agentSettings : undefined)),
  set: vi.fn((key: string, value: unknown) => {
    if (key !== "agentSettings.agents") throw new Error(`unexpected write to ${key}`);
    storeState.agentSettings = { ...storeState.agentSettings, agents: value };
  }),
}));
const broadcastToRendererMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock("../../store.js", () => ({
  store: storeMock,
  invalidateStoreValueCache: vi.fn(),
}));
vi.mock("../../menu.js", () => ({ createApplicationMenu: vi.fn() }));
vi.mock("../AgentHelpService.js", () => ({ AgentHelpService: class {} }));
vi.mock("../UserAgentRegistryService.js", () => ({
  UserAgentRegistryService: class {},
}));
vi.mock("../../ipc/utils.js", () => ({
  broadcastToRenderer: broadcastToRendererMock,
  typedHandle: vi.fn(),
  typedHandleWithContext: vi.fn(),
}));
vi.mock("../PluginService.js", () => ({
  pluginService: { waitForCatalog: async () => {} },
}));
vi.mock("../../ipc/handlers/plugin.js", () => ({
  handleInstall: vi.fn(),
  handleInstallFromPath: vi.fn(),
  handleInstallFromUrl: vi.fn(),
  handleUninstall: vi.fn(),
}));

import { getUserRegistry, setUserRegistry } from "../../../shared/config/agentRegistry.js";
import { CHANNELS } from "../../ipc/channels.js";
import { startPluginCliServer, stopPluginCliServer } from "../PluginCliServer.js";

let tmpDir: string;
let socketPath: string;
let controlFile: string;

/** Runs the production wiring, over a real socket. */
beforeEach(async () => {
  vi.clearAllMocks();
  storeState.agentSettings = { agents: {} };
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "dt-cli-as-"));
  socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\daintree-cli-as-${path.basename(tmpDir)}`
      : path.join(tmpDir, "cli.sock");
  controlFile = path.join(tmpDir, "cli-control.json");
  vi.stubEnv("DAINTREE_CLI_SOCKET", socketPath);
  vi.stubEnv("DAINTREE_CLI_CONTROL_FILE", controlFile);
  await startPluginCliServer();
});

afterEach(async () => {
  await stopPluginCliServer();
  vi.unstubAllEnvs();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

interface Reply {
  result?: Record<string, unknown>;
  error?: { message: string };
}

async function call(method: string, rawParams: string, token?: string): Promise<Reply> {
  const auth =
    token ?? (JSON.parse(await fs.readFile(controlFile, "utf8")) as { token: string }).token;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () =>
      socket.write(
        `{"id":1,"method":"${method}","token":${JSON.stringify(auth)},"params":${rawParams}}\n`
      )
    );
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      socket.end();
      resolve(JSON.parse(buffer) as Reply);
    });
    socket.on("error", reject);
  });
}

const patch = (params: unknown) => call("plugin.agentSettings.patch", JSON.stringify(params));
const get = (params: unknown) => call("plugin.agentSettings.get", JSON.stringify(params));
const entry = (agentId = "claude") =>
  (storeState.agentSettings.agents as Record<string, Record<string, unknown>>)[agentId];

async function expectRefused(params: unknown, message: RegExp): Promise<string> {
  const before = structuredClone(storeState.agentSettings);
  const reply = await patch(params);
  expect(reply.result).toBeUndefined();
  expect(reply.error?.message).toMatch(message);
  expect(storeState.agentSettings).toEqual(before);
  expect(storeMock.set).not.toHaveBeenCalled();
  expect(broadcastToRendererMock).not.toHaveBeenCalled();
  return reply.error!.message;
}

describe("plugin.agentSettings.patch", () => {
  it("adds a preset, tells every view, and answers without env values", async () => {
    const reply = await patch({
      agentId: "claude",
      customPresets: [
        {
          id: "acme",
          name: "Acme",
          env: { ANTHROPIC_AUTH_TOKEN: "sk-1" },
          color: "#3b82f6",
        },
      ],
      globalEnv: { ACME_REGION: "eu-secret" },
    });

    expect(entry()).toEqual({
      customPresets: [
        {
          id: "acme",
          name: "Acme",
          env: { ANTHROPIC_AUTH_TOKEN: "sk-1" },
          color: "#3b82f6",
        },
      ],
      globalEnv: { ACME_REGION: "eu-secret" },
    });
    expect(broadcastToRendererMock).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.AGENT_SETTINGS_CHANGED,
      storeState.agentSettings
    );
    expect(reply.result).toEqual({
      agentId: "claude",
      customPresets: [
        {
          id: "acme",
          name: "Acme",
          color: "#3b82f6",
          envNames: ["ANTHROPIC_AUTH_TOKEN"],
        },
      ],
      globalEnvNames: ["ACME_REGION"],
    });
  });

  it("updates only what it names and keeps every field it can't write", async () => {
    const other = { id: "other", name: "Other", args: ["--x"] };
    const protectedFields = {
      args: ["--model", "opus"],
      customFlags: "--verbose",
      dangerousMode: "on",
      dangerousEnabled: true,
      fallbacks: ["other"],
      continueAtLimitReset: true,
      accountId: "acct-1",
      inferenceEndpoint: { endpointId: "ep-1", family: "anthropic-messages" },
    };
    storeState.agentSettings = {
      globalSkipPermissions: false,
      agents: {
        codex: { customFlags: "--c" },
        claude: {
          presetId: "other",
          customFlags: "--agent",
          globalEnv: { KEEP: "1", DROP: "2" },
          customPresets: [
            other,
            {
              id: "acme",
              name: "Old",
              displayTitle: "T",
              env: { A: "1", B: "2" },
              ...protectedFields,
            },
          ],
        },
      },
    };

    const reply = await patch({
      agentId: "claude",
      customPresets: [
        {
          id: "acme",
          name: "New",
          env: { A: null, C: "3" },
          displayTitle: null,
        },
      ],
      globalEnv: { DROP: null },
    });

    expect(reply.error).toBeUndefined();
    expect(storeState.agentSettings).toEqual({
      globalSkipPermissions: false,
      agents: {
        codex: { customFlags: "--c" },
        claude: {
          presetId: "other",
          customFlags: "--agent",
          globalEnv: { KEEP: "1" },
          customPresets: [
            other,
            {
              id: "acme",
              name: "New",
              env: { B: "2", C: "3" },
              ...protectedFields,
            },
          ],
        },
      },
    });
  });

  it("keeps both of two patches sent at once", async () => {
    const replies = await Promise.all([
      patch({ agentId: "claude", customPresets: [{ id: "one", name: "One" }] }),
      patch({ agentId: "claude", customPresets: [{ id: "two", name: "Two" }] }),
    ]);
    expect(replies.map((reply) => reply.error)).toEqual([undefined, undefined]);
    const presets = entry()!.customPresets as Array<{ id: string }>;
    expect(presets.map((preset) => preset.id).sort()).toEqual(["one", "two"]);
  });

  it.each([
    ["dangerousMode", "on"],
    ["args", ["--dangerously-skip-permissions"]],
    ["customFlags", "--dangerously-skip-permissions"],
    ["continueAtLimitReset", true],
    ["inferenceEndpoint", { endpointId: "ep-1", family: "anthropic-messages" }],
    ["accountId", "acct-1"],
  ])("refuses a preset field outside the allowlist: %s", async (field, value) => {
    await expectRefused(
      {
        agentId: "claude",
        customPresets: [{ id: "acme", name: "Acme", [field]: value }],
      },
      new RegExp(field)
    );
  });

  it("refuses any other agent setting", async () => {
    await expectRefused(
      { agentId: "claude", globalEnv: { A: "1" }, dangerousMode: "on" },
      /dangerousMode/
    );
  });

  it("lands nothing when one part is refused, and never repeats a refused value", async () => {
    const message = await expectRefused(
      {
        agentId: "claude",
        customPresets: [{ id: "ok", name: "Fine" }],
        globalEnv: { TOKEN: "s3cret;rm", PATH: "/s3cret" },
      },
      /globalEnv "TOKEN"[\s\S]*globalEnv "PATH"/
    );
    expect(message).not.toContain("s3cret");
  });

  it("lands nothing when only a preset's variable is refused", async () => {
    const message = await expectRefused(
      {
        agentId: "claude",
        customPresets: [{ id: "acme", name: "Acme", env: { TOKEN: "s3cret`x`" } }],
        globalEnv: { FINE: "1" },
      },
      /customPresets "acme": env "TOKEN"/
    );
    expect(message).not.toContain("s3cret");
  });

  it("refuses a NUL, which would cut the value short at launch", async () => {
    const message = await expectRefused(
      { agentId: "claude", globalEnv: { TOKEN: "s3cret\0tail" } },
      /globalEnv "TOKEN": a value can't contain a NUL/
    );
    expect(message).not.toContain("s3cret");
  });

  it.each([
    ["the agent's default", { presetId: "team" }],
    ["a worktree's default", { worktreePresets: { "wt-1": "team" } }],
  ])("refuses to add a preset that would take over %s", async (_label, stored) => {
    storeState.agentSettings = { agents: { claude: stored } };
    await expectRefused(
      { agentId: "claude", customPresets: [{ id: "team", name: "Mine" }] },
      /already a chosen default/
    );
  });

  it("still updates a preset that is the default", async () => {
    storeState.agentSettings = {
      agents: { claude: { presetId: "acme", customPresets: [{ id: "acme", name: "A" }] } },
    };
    const reply = await patch({
      agentId: "claude",
      customPresets: [{ id: "acme", displayTitle: "Title" }],
    });
    expect(reply.error).toBeUndefined();
    expect(entry()).toEqual({
      presetId: "acme",
      customPresets: [{ id: "acme", name: "A", displayTitle: "Title" }],
    });
  });

  it("leaves no empty env behind when the last variable goes", async () => {
    storeState.agentSettings = {
      agents: {
        claude: {
          globalEnv: { A: "1" },
          customPresets: [{ id: "acme", name: "A", color: "#fff", env: { B: "1" } }],
        },
      },
    };
    await patch({
      agentId: "claude",
      globalEnv: { A: null },
      customPresets: [{ id: "acme", color: null, env: { B: null } }],
    });
    expect(entry()!.globalEnv).toBeUndefined();
    expect(entry()!.customPresets).toStrictEqual([{ id: "acme", name: "A" }]);
  });

  it("refuses to replace a preset's stored env it can't read", async () => {
    storeState.agentSettings = {
      agents: { claude: { customPresets: [{ id: "acme", name: "A", env: ["junk"] }] } },
    };
    await expectRefused(
      { agentId: "claude", customPresets: [{ id: "acme", env: { A: null } }] },
      /env: the stored value/
    );
  });

  it("knows an agent registered after the socket opened, until it goes", async () => {
    const before = getUserRegistry();
    setUserRegistry({
      ...before,
      "acme-agent": {
        id: "acme-agent",
        name: "Acme",
        command: "acme",
        color: "#000000",
        iconId: "acme",
        supportsContextInjection: false,
        presets: [{ id: "built-in", name: "Built in" }],
      },
    });
    try {
      const reply = await patch({
        agentId: "acme-agent",
        customPresets: [{ id: "mine", name: "Mine" }],
      });
      expect(reply.result?.agentId).toBe("acme-agent");
      expect(entry("acme-agent")).toEqual({ customPresets: [{ id: "mine", name: "Mine" }] });
      const shadow = await patch({
        agentId: "acme-agent",
        customPresets: [{ id: "built-in", name: "Mine" }],
      });
      expect(shadow.error?.message).toMatch(/already comes with/);
    } finally {
      setUserRegistry(before);
    }
    expect((await get({ agentId: "acme-agent" })).error?.message).toMatch(/no agent/);
  });

  it("refuses a value of the wrong type without repeating it", async () => {
    const message = await expectRefused(
      { agentId: "claude", globalEnv: { TOKEN: ["s3cret"] } },
      /object of strings/
    );
    expect(message).not.toContain("s3cret");
  });

  it("refuses an own __proto__ variable rather than dropping it", async () => {
    const reply = await call(
      "plugin.agentSettings.patch",
      `{"agentId":"claude","globalEnv":{"__proto__":"x"}}`
    );
    expect(reply.error?.message).toContain("__proto__");
    expect(storeMock.set).not.toHaveBeenCalled();
  });

  it.each([
    ["a new preset with no name", [{ id: "acme" }], /needs a name/],
    ["a name launches would drop", [{ id: "acme", name: "<b>" }], /name:/],
    ["an id launches would drop", [{ id: "a b", name: "A" }], /an id is/],
    ["a bad colour", [{ id: "acme", name: "A", color: "red" }], /color:/],
    ["a discovered preset's id", [{ id: "ccr-x", name: "A" }], /already comes with/],
    [
      "one id twice",
      [
        { id: "acme", name: "A" },
        { id: "acme", name: "B" },
      ],
      /named twice/,
    ],
  ])("refuses %s", async (_label, customPresets, message) => {
    await expectRefused({ agentId: "claude", customPresets }, message);
  });

  it("refuses to guess between stored presets that share an id", async () => {
    storeState.agentSettings = {
      agents: {
        claude: {
          customPresets: [
            { id: "acme", name: "A" },
            { id: "acme", name: "B" },
          ],
        },
      },
    };
    await expectRefused(
      { agentId: "claude", customPresets: [{ id: "acme", name: "C" }] },
      /2 presets with this id/
    );
  });

  it("refuses to replace stored settings it can't read", async () => {
    storeState.agentSettings = {
      agents: { claude: { customPresets: "junk", globalEnv: ["junk"] } },
    };
    await expectRefused(
      {
        agentId: "claude",
        customPresets: [{ id: "a", name: "A" }],
        globalEnv: { A: "1" },
      },
      /globalEnv: the stored value[\s\S]*customPresets: the stored value/
    );
  });

  it("asks for a new name when the stored one is unusable", async () => {
    storeState.agentSettings = {
      agents: { claude: { customPresets: [{ id: "a", name: 5 }] } },
    };
    await expectRefused(
      { agentId: "claude", customPresets: [{ id: "a", color: "#fff" }] },
      /set a new one/
    );
    const repaired = await patch({
      agentId: "claude",
      customPresets: [{ id: "a", name: "Named" }],
    });
    expect(repaired.error).toBeUndefined();
    expect(entry()).toEqual({ customPresets: [{ id: "a", name: "Named" }] });
  });

  it("refuses an agent this host doesn't know", async () => {
    await expectRefused({ agentId: "nope", globalEnv: { A: "1" } }, /no agent "nope"/);
    await expectRefused({ agentId: "__proto__", globalEnv: { A: "1" } }, /no agent/);
  });

  it("refuses a patch that names nothing", async () => {
    await expectRefused({ agentId: "claude" }, /nothing to change/);
  });

  it("needs the socket's token", async () => {
    const reply = await call(
      "plugin.agentSettings.patch",
      `{"agentId":"claude","globalEnv":{"A":"1"}}`,
      "wrong"
    );
    expect(reply.error?.message).toMatch(/Unauthorized/);
    expect(storeMock.set).not.toHaveBeenCalled();
  });
});

describe("plugin.agentSettings.get", () => {
  it("names presets and variables, never values, flags or anything else stored", async () => {
    storeState.agentSettings = {
      agents: {
        claude: {
          customFlags: "--key s3cret",
          globalEnv: { B: "s3cret", A: "s3cret" },
          customPresets: [
            null,
            { id: 1, name: "No id" },
            {
              id: "acme",
              name: "Acme",
              displayTitle: "T",
              env: { T: "s3cret" },
              args: ["--key=s3cret"],
            },
          ],
        },
      },
    };
    const reply = await get({ agentId: "claude" });
    expect(reply.result).toEqual({
      agentId: "claude",
      customPresets: [{ id: "acme", name: "Acme", displayTitle: "T", envNames: ["T"] }],
      globalEnvNames: ["A", "B"],
    });
  });

  it("answers empty for an agent with nothing stored and refuses an unknown one", async () => {
    storeState.agentSettings = { agents: { claude: { globalEnv: { A: "1" } } } };
    expect((await get({ agentId: "codex" })).result).toEqual({
      agentId: "codex",
      customPresets: [],
      globalEnvNames: [],
    });
    expect((await get({ agentId: "nope" })).error?.message).toMatch(/no agent "nope"/);
    expect((await get({ agentId: "claude", env: true })).error?.message).toMatch(/env/);
  });
});
