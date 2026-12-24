import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({ endpoints: [] as Array<Record<string, unknown>> }));
vi.mock("../../store.js", () => ({
  store: {
    get: vi.fn((key: string, fallback?: unknown) =>
      key === "inferenceEndpoints" ? structuredClone(stored.endpoints) : fallback
    ),
    set: vi.fn(),
  },
}));
vi.mock("../../ipc/utils.js", () => ({ broadcastToRenderer: vi.fn() }));

import { setInferenceEndpointCipherForTests } from "../InferenceEndpointService.js";
import { listVoiceCleanupEndpoints, resolveVoiceCleanupEndpoint } from "../voiceCleanupEndpoint.js";
import type { VoiceInputSettings } from "../../../shared/types/ipc/api.js";

const decrypt = vi.fn();

const endpoint = (over: Record<string, unknown> = {}) => ({
  id: "gw",
  name: "Gateway",
  baseUrls: {
    "anthropic-messages": "https://gw.example.com/anthropic",
    "openai-responses": "https://gw.example.com/v1",
  },
  model: "glm-5",
  keyCipher: "sealed:sk-gw",
  revision: 1,
  ...over,
});

const choice = (
  over: Partial<VoiceInputSettings> = {}
): Parameters<typeof resolveVoiceCleanupEndpoint>[0] => ({
  correctionProvider: "endpoint",
  correctionEndpointId: "gw",
  ...over,
});

beforeEach(() => {
  stored.endpoints = [endpoint()];
  decrypt.mockReset();
  decrypt.mockImplementation(async (sealed: string) => ({
    plaintext: sealed.slice("sealed:".length),
    reencrypt: false,
  }));
  setInferenceEndpointCipherForTests({ tier: () => "keychain", encrypt: vi.fn(), decrypt });
});

afterEach(() => setInferenceEndpointCipherForTests(null));

describe("resolveVoiceCleanupEndpoint", () => {
  it("asks through Responses by default, on the endpoint's own URL, model and key", async () => {
    expect(await resolveVoiceCleanupEndpoint(choice())).toEqual({
      target: {
        model: "glm-5",
        apiKey: "sk-gw",
        endpoint: {
          name: "Gateway",
          api: "openai-responses",
          url: "https://gw.example.com/v1/responses",
          revision: 1,
        },
        stillCurrent: expect.any(Function),
      },
    });
  });

  it("asks through Messages when chosen, on the model named in settings", async () => {
    expect(
      await resolveVoiceCleanupEndpoint(
        choice({
          correctionEndpointApi: "anthropic-messages",
          correctionEndpointModel: "qwen/qwen4:32b",
        })
      )
    ).toMatchObject({
      target: {
        model: "qwen/qwen4:32b",
        endpoint: {
          api: "anthropic-messages",
          url: "https://gw.example.com/anthropic/v1/messages",
        },
      },
    });
  });

  it.each([
    ["http://localhost:8080/v1", true],
    ["http://127.0.0.1:8080/v1", true],
    ["http://[::1]:8080/v1", true],
    ["http://192.168.1.20:8080/v1", false],
    ["http://gw.local/v1", false],
    ["http://localhost.example.com/v1", false],
  ])("takes plain HTTP on this machine alone: %s", async (url, allowed) => {
    stored.endpoints = [endpoint({ baseUrls: { "openai-responses": url } })];

    const resolved = await resolveVoiceCleanupEndpoint(choice());

    if (allowed) {
      expect(resolved).toMatchObject({ target: { endpoint: { url: `${url}/responses` } } });
    } else {
      expect(resolved).toEqual({
        failure: { reason: "endpoint_insecure", provider: "endpoint", endpointName: "Gateway" },
      });
      expect(decrypt).not.toHaveBeenCalled();
    }
    expect(listVoiceCleanupEndpoints()[0]!.apis).toEqual([
      { api: "openai-responses", insecure: !allowed },
    ]);
  });

  it.each([
    ["was removed", () => (stored.endpoints = []), "endpoint_removed"],
    [
      "dropped the API",
      () =>
        (stored.endpoints = [
          endpoint({ baseUrls: { "anthropic-messages": "https://gw.example.com" } }),
        ]),
      "endpoint_api_missing",
    ],
    [
      "has no model",
      () => (stored.endpoints = [endpoint({ model: undefined })]),
      "endpoint_model_missing",
    ],
    [
      "has a key the keychain won't give",
      () => decrypt.mockRejectedValue(new Error("locked")),
      "endpoint_key_unreadable",
    ],
  ])("says why when the endpoint %s, naming no other provider", async (_label, arrange, reason) => {
    arrange();
    const resolved = await resolveVoiceCleanupEndpoint(choice());
    expect(resolved).toMatchObject({ failure: { reason, provider: "endpoint" } });
    expect(resolved).not.toHaveProperty("target");
  });

  it("uses neither the URL nor the key an edit replaced while the keychain answered", async () => {
    decrypt.mockImplementationOnce(async () => {
      stored.endpoints = [
        endpoint({
          baseUrls: { "openai-responses": "https://new.example.com/v1" },
          keyCipher: "sealed:sk-new",
          revision: 2,
        }),
      ];
      return { plaintext: "sk-gw", reencrypt: false };
    });
    expect(await resolveVoiceCleanupEndpoint(choice())).toMatchObject({
      target: {
        apiKey: "sk-new",
        endpoint: { url: "https://new.example.com/v1/responses", revision: 2 },
      },
    });
  });

  it("takes a new key saved at the same URL while the keychain answered", async () => {
    decrypt.mockImplementationOnce(async () => {
      stored.endpoints = [endpoint({ keyCipher: "sealed:sk-new", revision: 2 })];
      return { plaintext: "sk-gw", reencrypt: false };
    });
    expect(await resolveVoiceCleanupEndpoint(choice())).toMatchObject({
      target: { apiKey: "sk-new" },
    });
  });

  it("knows once the endpoint it read has been edited or removed", async () => {
    const resolved = await resolveVoiceCleanupEndpoint(choice());
    if (!("target" in resolved)) throw new Error("expected a target");
    expect(resolved.target.stillCurrent!()).toBe(true);
    stored.endpoints = [endpoint({ revision: 2 })];
    expect(resolved.target.stillCurrent!()).toBe(false);
    stored.endpoints = [];
    expect(resolved.target.stillCurrent!()).toBe(false);
  });

  it("uses nothing of an endpoint removed while the keychain answered", async () => {
    decrypt.mockImplementationOnce(async () => {
      stored.endpoints = [];
      return { plaintext: "sk-gw", reencrypt: false };
    });
    expect(await resolveVoiceCleanupEndpoint(choice())).toEqual({
      failure: { reason: "endpoint_removed", provider: "endpoint" },
    });
  });
});

describe("listVoiceCleanupEndpoints", () => {
  it("lists the APIs cleanup speaks, Responses first, and never a key", () => {
    stored.endpoints = [
      endpoint(),
      endpoint({
        id: "chat",
        name: "Chat only",
        baseUrls: { "openai-chat": "https://chat.example.com/v1" },
      }),
      endpoint({
        id: "claude",
        name: "Messages only",
        baseUrls: { "anthropic-messages": "https://claude.example.com" },
      }),
    ];
    const list = listVoiceCleanupEndpoints();
    expect(list).toEqual([
      {
        id: "gw",
        name: "Gateway",
        revision: 1,
        model: "glm-5",
        apis: [
          { api: "openai-responses", insecure: false },
          { api: "anthropic-messages", insecure: false },
        ],
      },
      { id: "chat", name: "Chat only", revision: 1, model: "glm-5", apis: [] },
      {
        id: "claude",
        name: "Messages only",
        revision: 1,
        model: "glm-5",
        apis: [{ api: "anthropic-messages", insecure: false }],
      },
    ]);
    expect(JSON.stringify(list)).not.toContain("sealed");
  });
});
