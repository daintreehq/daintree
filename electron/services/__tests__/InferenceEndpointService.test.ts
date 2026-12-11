import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakeStore = vi.hoisted(() => {
  let data: Record<string, unknown> = {};
  return {
    reset(initial: Record<string, unknown>) {
      data = structuredClone(initial);
    },
    dump: () => data,
    get: vi.fn((key: string, fallback?: unknown) =>
      data[key] === undefined ? fallback : structuredClone(data[key])
    ),
    set: vi.fn((key: string, value: unknown) => {
      if (key === "agentSettings.agents") {
        data.agentSettings = { ...(data.agentSettings as object), agents: structuredClone(value) };
        return;
      }
      data[key] = structuredClone(value);
    }),
  };
});
vi.mock("../../store.js", () => ({ store: fakeStore }));

const broadcastMock = vi.hoisted(() => vi.fn());
vi.mock("../../ipc/utils.js", () => ({ broadcastToRenderer: broadcastMock }));

import {
  createInferenceEndpoint,
  getInferenceEndpointsSnapshot,
  removeInferenceEndpoint,
  resolveInferenceLaunch,
  setInferenceEndpointCipherForTests,
  updateInferenceEndpoint,
} from "../InferenceEndpointService.js";
import { CHANNELS } from "../../ipc/channels.js";
import type { SecretCipher, SecretStorageTier } from "../plugin/secretCipher.js";
import type { AgentPreset } from "../../../shared/config/agentRegistry.js";
import type { InferenceEndpointFields } from "../../../shared/types/ipc/inferenceEndpoints.js";

let tier: SecretStorageTier = "keychain";
const fakeCipher: SecretCipher = {
  tier: () => tier,
  encrypt: vi.fn(async (plaintext: string) => `sealed:${plaintext}`),
  decrypt: vi.fn(async (ciphertext: string) => {
    if (!ciphertext.startsWith("sealed:")) throw new Error("bad ciphertext");
    return { plaintext: ciphertext.slice("sealed:".length), reencrypt: false };
  }),
};

const fields = {
  name: "Gateway",
  color: "#336699",
  baseUrls: {
    "anthropic-messages": "https://gw.example.com/",
    "openai-responses": "https://gw.example.com/v1",
  },
  model: "glm-5",
};

function presetsOf(agentId: string): AgentPreset[] {
  const settings = fakeStore.dump().agentSettings as { agents: Record<string, unknown> };
  return ((settings.agents[agentId] as { customPresets?: AgentPreset[] })?.customPresets ??
    []) as AgentPreset[];
}

function storedEndpoints(): Array<Record<string, unknown>> {
  return (fakeStore.dump().inferenceEndpoints ?? []) as Array<Record<string, unknown>>;
}

beforeEach(() => {
  vi.clearAllMocks();
  tier = "keychain";
  setInferenceEndpointCipherForTests(fakeCipher);
  fakeStore.reset({
    agentSettings: {
      agents: { claude: { presetId: "keep-me", customPresets: [{ id: "mine", name: "Mine" }] } },
    },
  });
});

afterEach(() => {
  setInferenceEndpointCipherForTests(null);
});

describe("createInferenceEndpoint", () => {
  it("seals one key and links a preset in each chosen agent, on the family each speaks", async () => {
    const snapshot = await createInferenceEndpoint({
      fields,
      key: " sk-gw ",
      agentIds: ["claude", "codex"],
    });

    expect(fakeCipher.encrypt).toHaveBeenCalledTimes(1);
    expect(fakeCipher.encrypt).toHaveBeenCalledWith("sk-gw");
    const [endpoint] = snapshot.endpoints;
    expect(endpoint.baseUrls["anthropic-messages"]).toBe("https://gw.example.com");
    expect(endpoint).not.toHaveProperty("keyCipher");
    expect(storedEndpoints()[0].keyCipher).toBe("sealed:sk-gw");

    const claude = presetsOf("claude");
    expect(claude.map((p) => p.id)).toContain("mine");
    const linked = claude.find((p) => p.inferenceEndpoint);
    expect(linked).toMatchObject({
      name: "Gateway",
      color: "#336699",
      inferenceEndpoint: { endpointId: endpoint.id, family: "anthropic-messages" },
    });
    expect(linked?.env).toBeUndefined();
    expect(presetsOf("codex")[0].inferenceEndpoint?.family).toBe("openai-responses");
    expect(endpoint.presets.map((p) => p.agentId).sort()).toEqual(["claude", "codex"]);
    expect(broadcastMock).toHaveBeenCalledWith(CHANNELS.AGENT_SETTINGS_CHANGED, expect.anything());
    expect(broadcastMock).toHaveBeenCalledWith(
      CHANNELS.INFERENCE_ENDPOINTS_CHANGED,
      expect.objectContaining({ keyStorage: "keychain" })
    );
    expect(JSON.stringify(broadcastMock.mock.calls)).not.toContain("sk-gw");
  });

  it("refuses an agent that can't use the endpoint before asking the keychain", async () => {
    await expect(createInferenceEndpoint({ fields, key: "k", agentIds: ["qwen"] })).rejects.toThrow(
      /Qwen Code can't use this endpoint/
    );
    await expect(
      createInferenceEndpoint({
        fields: { ...fields, model: undefined, baseUrls: { "openai-chat": "https://gw/v1" } },
        key: "k",
        agentIds: ["aider"],
      })
    ).rejects.toThrow(/needs a default model/);
    expect(fakeCipher.encrypt).not.toHaveBeenCalled();
    expect(storedEndpoints()).toEqual([]);
  });

  it("stores nothing when the keychain can't seal the key", async () => {
    tier = "unavailable";
    await expect(
      createInferenceEndpoint({ fields, key: "k", agentIds: ["claude"] })
    ).rejects.toThrow(/Secure storage is unavailable/);
    expect(storedEndpoints()).toEqual([]);
    expect(presetsOf("claude").map((p) => p.id)).toEqual(["mine"]);
  });

  it("refuses a key OpenCode's inline config couldn't carry", async () => {
    const unsafe = [
      'sk-"x',
      "sk\\x",
      "sk x",
      "sk\u00a0x",
      "sk\u2003x",
      "{file:~/.ssh/id_ed25519}",
      "sk{x",
      "sk}x",
    ];
    const controls = Array.from({ length: 0x20 }, (_, code) => `sk${String.fromCharCode(code)}x`);
    for (const key of [...unsafe, ...controls, "sk\u007fx"]) {
      await expect(createInferenceEndpoint({ fields, key, agentIds: [] })).rejects.toThrow(
        /spaces, quotes, backslashes, braces or control characters/
      );
    }
    expect(fakeCipher.encrypt).not.toHaveBeenCalled();
  });

  it("refuses a URL that carries credentials", async () => {
    await expect(
      createInferenceEndpoint({
        fields: { ...fields, baseUrls: { "openai-chat": "https://u:p@gw/v1" } },
        key: "k",
        agentIds: [],
      })
    ).rejects.toThrow(/without a user name/);
  });
});

describe("updateInferenceEndpoint", () => {
  async function created(
    agentIds = ["claude", "opencode"],
    endpointFields: InferenceEndpointFields = fields
  ) {
    const snapshot = await createInferenceEndpoint({
      fields: endpointFields,
      key: "old-key",
      agentIds,
    });
    vi.clearAllMocks();
    return { id: snapshot.endpoints[0].id, revision: snapshot.endpoints[0].revision };
  }

  it("rotates the key without writing a single preset", async () => {
    const { id, revision } = await created();
    await updateInferenceEndpoint({ id, revision, fields, key: "new-key" });
    expect(storedEndpoints()[0].keyCipher).toBe("sealed:new-key");
    expect(fakeStore.set).not.toHaveBeenCalledWith("agentSettings.agents", expect.anything());
  });

  it("keeps the sealed key when none is given", async () => {
    const { id, revision } = await created();
    await updateInferenceEndpoint({ id, revision, fields: { ...fields, model: "glm-6" } });
    expect(fakeCipher.encrypt).not.toHaveBeenCalled();
    expect(storedEndpoints()[0]).toMatchObject({ keyCipher: "sealed:old-key", model: "glm-6" });
  });

  it("refuses an edit made from an older view, so a rotated key never meets the URL it replaced", async () => {
    const { id, revision } = await created();
    // Another window moves the endpoint to a new host with that host's key.
    await updateInferenceEndpoint({
      id,
      revision,
      fields: {
        ...fields,
        baseUrls: { ...fields.baseUrls, "anthropic-messages": "https://b.example" },
      },
      key: "b-key",
    });
    // This one still shows the old host, and only renames.
    await expect(
      updateInferenceEndpoint({ id, revision, fields: { ...fields, name: "Renamed" } })
    ).rejects.toThrow(/changed in another window/);
    expect(storedEndpoints()[0]).toMatchObject({
      name: "Gateway",
      keyCipher: "sealed:b-key",
      baseUrls: { "anthropic-messages": "https://b.example" },
    });
    await expect(removeInferenceEndpoint({ id, revision, presets: "remove" })).rejects.toThrow(
      /changed in another window/
    );
    expect(storedEndpoints()).toHaveLength(1);
    expect(presetsOf("claude").filter((p) => p.inferenceEndpoint)).toHaveLength(1);
    expect(presetsOf("opencode")).toHaveLength(1);
  });

  it("carries a rename to presets still named after the endpoint, not to one renamed by hand", async () => {
    const { id, revision } = await created();
    const settings = fakeStore.dump().agentSettings as {
      agents: Record<string, { customPresets: AgentPreset[] }>;
    };
    const opencode = settings.agents.opencode.customPresets[0];
    opencode.name = "My OpenCode";
    await updateInferenceEndpoint({ id, revision, fields: { ...fields, name: "Gateway 2" } });
    expect(presetsOf("claude").find((p) => p.inferenceEndpoint)?.name).toBe("Gateway 2");
    expect(presetsOf("opencode")[0].name).toBe("My OpenCode");
  });

  it("moves a preset to another family its CLI speaks when its own is dropped", async () => {
    const both = {
      ...fields,
      baseUrls: {
        "openai-chat": "https://gw.example.com/v1",
        "anthropic-messages": "https://gw.example.com",
      },
    };
    const { id, revision } = await created(["opencode"], both);
    const presetId = presetsOf("opencode")[0].id;
    // OpenCode takes Chat Completions first when the endpoint serves both.
    expect(presetsOf("opencode")[0].inferenceEndpoint?.family).toBe("openai-chat");
    await updateInferenceEndpoint({
      id,
      revision,
      fields: { ...fields, baseUrls: { "anthropic-messages": "https://gw.example.com" } },
    });
    expect(presetsOf("opencode")).toEqual([
      expect.objectContaining({
        id: presetId,
        inferenceEndpoint: { endpointId: id, family: "anthropic-messages" },
      }),
    ]);
  });

  it("refuses an edit that would leave a linked preset with nothing to launch on", async () => {
    const { id, revision } = await created();
    await expect(
      updateInferenceEndpoint({
        id,
        revision,
        fields: { ...fields, baseUrls: { gemini: "https://g" } },
      })
    ).rejects.toThrow(/needs an API this endpoint no longer lists/);
    await expect(
      updateInferenceEndpoint({ id, revision, fields: { ...fields, model: "" } })
    ).rejects.toThrow(/needs a default model/);
    expect(storedEndpoints()[0]).toMatchObject({
      model: "glm-5",
      revision,
      baseUrls: {
        "anthropic-messages": "https://gw.example.com",
        "openai-responses": "https://gw.example.com/v1",
      },
    });
  });

  it("adds presets only for agents not linked yet", async () => {
    const { id, revision } = await created();
    await updateInferenceEndpoint({ id, revision, fields, addAgentIds: ["claude", "codex"] });
    expect(presetsOf("claude").filter((p) => p.inferenceEndpoint)).toHaveLength(1);
    expect(presetsOf("codex")).toEqual([
      expect.objectContaining({
        inferenceEndpoint: { endpointId: id, family: "openai-responses" },
      }),
    ]);
  });
});

describe("removeInferenceEndpoint", () => {
  async function created() {
    const other = await createInferenceEndpoint({
      fields: { ...fields, name: "Other" },
      key: "k",
      agentIds: [],
    });
    const snapshot = await createInferenceEndpoint({
      fields,
      key: "k",
      agentIds: ["claude", "codex"],
    });
    const endpoint = snapshot.endpoints.find((e) => e.name === "Gateway")!;
    return { id: endpoint.id, revision: endpoint.revision, otherId: other.endpoints[0].id };
  }

  it("removes the endpoint and its presets, leaving the user's others", async () => {
    const { id, revision, otherId } = await created();
    const snapshot = await removeInferenceEndpoint({ id, revision, presets: "remove" });
    expect(snapshot.endpoints.map((e) => e.id)).toEqual([otherId]);
    expect(storedEndpoints().map((e) => e.id)).toEqual([otherId]);
    expect(presetsOf("claude").map((p) => p.id)).toEqual(["mine"]);
    expect(presetsOf("codex")).toEqual([]);
  });

  it("keeps presets unlinked, with nothing of the endpoint left in them", async () => {
    const { id, revision } = await created();
    const before = presetsOf("claude").find((p) => p.inferenceEndpoint)!;
    await removeInferenceEndpoint({ id, revision, presets: "keep" });
    const claude = presetsOf("claude").find((p) => p.id === before.id);
    expect(claude).toEqual({ id: before.id, name: "Gateway", color: "#336699" });
    expect(presetsOf("codex")[0]).not.toHaveProperty("inferenceEndpoint");
    expect(presetsOf("codex")[0]).not.toHaveProperty("args");
    expect(storedEndpoints().map((e) => e.name)).toEqual(["Other"]);
  });
});

describe("resolveInferenceLaunch", () => {
  it("hands a linked preset's launch the endpoint's env, args and key as they are now", async () => {
    const { endpoints } = await createInferenceEndpoint({
      fields,
      key: "k1",
      agentIds: ["claude", "codex"],
    });
    const { id, revision } = endpoints[0];
    const claudePreset = presetsOf("claude").find((p) => p.inferenceEndpoint)!;
    await updateInferenceEndpoint({
      id,
      revision,
      fields: {
        ...fields,
        baseUrls: { ...fields.baseUrls, "anthropic-messages": "https://new.gw" },
      },
      key: "k2",
    });

    const launch = await resolveInferenceLaunch("claude", claudePreset.id, {
      ANTHROPIC_BASE_URL: "https://stale.example",
      ANTHROPIC_CUSTOM_HEADERS: "x-other: b",
    });
    expect(launch?.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://new.gw",
      ANTHROPIC_AUTH_TOKEN: "k2",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
    });
    expect(launch?.args).toEqual([]);

    const codex = await resolveInferenceLaunch("codex", presetsOf("codex")[0].id, {});
    expect(codex?.env).toEqual({ DAINTREE_INFERENCE_API_KEY: "k2" });
    expect(codex?.args).toContain(
      `model_providers.daintree-${id}.env_key="DAINTREE_INFERENCE_API_KEY"`
    );
    expect(codex?.args.join(" ")).not.toContain("k2");
  });

  it("gives nothing to a preset that isn't linked or belongs to another agent", async () => {
    await createInferenceEndpoint({ fields, key: "k", agentIds: ["claude"] });
    const linkedId = presetsOf("claude").find((p) => p.inferenceEndpoint)!.id;
    expect(await resolveInferenceLaunch("claude", "mine", {})).toBeNull();
    expect(await resolveInferenceLaunch("claude", undefined, {})).toBeNull();
    expect(await resolveInferenceLaunch("codex", linkedId, {})).toBeNull();
    expect(await resolveInferenceLaunch("claude", linkedId, {})).not.toBeNull();
  });

  it("refuses a linked launch it can't serve, rather than let the CLI's own provider take it", async () => {
    await createInferenceEndpoint({ fields, key: "k", agentIds: ["claude", "opencode"] });
    const claudeId = presetsOf("claude").find((p) => p.inferenceEndpoint)!.id;
    const opencodeId = presetsOf("opencode")[0].id;
    const [stored] = storedEndpoints();

    await expect(
      resolveInferenceLaunch("opencode", opencodeId, { OPENCODE_CONFIG_CONTENT: "// mine" })
    ).rejects.toThrow(/Couldn't apply inference endpoint "Gateway"/);

    // A link left pointing at a family the endpoint dropped (a crash between writes).
    fakeStore.reset({
      ...fakeStore.dump(),
      inferenceEndpoints: [{ ...stored, baseUrls: { "openai-responses": "https://gw/v1" } }],
    });
    await expect(resolveInferenceLaunch("claude", claudeId, {})).rejects.toThrow(
      /no longer lists what "Gateway" needs/
    );

    fakeStore.reset({ ...fakeStore.dump(), inferenceEndpoints: [] });
    await expect(resolveInferenceLaunch("claude", claudeId, {})).rejects.toThrow(
      /has been removed/
    );
  });

  it("refuses the launch when the key can't be read", async () => {
    await createInferenceEndpoint({ fields, key: "k", agentIds: ["claude"] });
    const linkedId = presetsOf("claude").find((p) => p.inferenceEndpoint)!.id;
    const [stored] = storedEndpoints();
    fakeStore.reset({
      ...fakeStore.dump(),
      inferenceEndpoints: [{ ...stored, keyCipher: "junk" }],
    });
    await expect(resolveInferenceLaunch("claude", linkedId, {})).rejects.toThrow(
      /Couldn't read the key for inference endpoint "Gateway"/
    );
    // A key sealed before the save-time check would read a file in OpenCode.
    fakeStore.reset({
      ...fakeStore.dump(),
      inferenceEndpoints: [{ ...stored, keyCipher: "sealed:{file:~/.ssh/id_ed25519}" }],
    });
    await expect(resolveInferenceLaunch("claude", linkedId, {})).rejects.toThrow(
      /can't be used. Edit the endpoint and enter its key again/
    );
    fakeStore.reset({
      ...fakeStore.dump(),
      inferenceEndpoints: [{ ...stored, keyCipher: 'sealed:sk-"x' }],
    });
    await expect(resolveInferenceLaunch("claude", linkedId, {})).rejects.toThrow(/can't be used/);
  });

  it("lists each endpoint with its presets, never its ciphertext, past a preset it can't read", async () => {
    const settings = fakeStore.dump().agentSettings as {
      agents: Record<string, { customPresets: unknown[] }>;
    };
    settings.agents.claude.customPresets.push({ id: "broken", name: 7 });
    await createInferenceEndpoint({ fields, key: "k", agentIds: ["claude"] });
    const snapshot = getInferenceEndpointsSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain("sealed:");
    expect(snapshot.endpoints[0].presets).toEqual([
      expect.objectContaining({ agentId: "claude", presetName: "Gateway" }),
    ]);
  });
});
