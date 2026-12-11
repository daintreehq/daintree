import { describe, expect, it } from "vitest";
import { BUILT_IN_AGENT_IDS } from "../../config/agentIds.js";
import {
  DAINTREE_INFERENCE_KEY_ENV,
  INFERENCE_API_FAMILIES,
  type InferenceEndpointConfig,
} from "../../config/inferenceEndpoints.js";
import { getAgentConfig } from "../../config/agentRegistry.js";
import { sanitizeAgentEnv } from "../agentPresets.js";
import {
  findInferenceRoute,
  inferenceAgentFit,
  InferenceProjectionError,
  describeInferenceRoute,
  normalizeInferenceBaseUrl,
  normalizeInferenceModel,
  normalizeInferenceName,
  projectInferenceRoute,
} from "../inferenceEndpoints.js";

const gateway: InferenceEndpointConfig = {
  id: "gw1",
  name: "Gateway",
  baseUrls: {
    "anthropic-messages": "https://gw.example.com",
    "openai-chat": "https://gw.example.com/v1",
    "openai-responses": "https://gw.example.com/v1",
    gemini: "https://gw.example.com/gemini",
  },
  model: "glm-5",
  claudeModels: { opus: "glm-5", haiku: "glm-4.5-air" },
};

function project(agentId: string, endpoint: InferenceEndpointConfig = gateway, inherited = {}) {
  const fit = inferenceAgentFit(agentId, endpoint);
  if (fit.kind !== "ready") throw new Error(`${agentId} is ${fit.kind}`);
  return projectInferenceRoute(fit.route, endpoint, inherited);
}

describe("inference endpoint declarations", () => {
  it("names a family each route can serve and a key variable outside its own env", () => {
    for (const agentId of BUILT_IN_AGENT_IDS) {
      const support = getAgentConfig(agentId)?.inferenceEndpoints;
      if (!support || !("routes" in support)) continue;
      const families = support.routes.map((route) => route.family);
      expect(new Set(families).size, agentId).toBe(families.length);
      for (const route of support.routes) {
        expect(INFERENCE_API_FAMILIES, agentId).toContain(route.family);
        if (route.kind === "env")
          expect(Object.keys(route.env), agentId).not.toContain(route.keyEnv);
      }
    }
  });

  it("gives Codex only the Responses family", () => {
    const fit = inferenceAgentFit("codex", { baseUrls: { "openai-chat": "https://x/v1" } });
    expect(fit).toEqual({ kind: "no-family", families: ["openai-responses"] });
  });

  it("keeps Kimi out with its reason", () => {
    expect(inferenceAgentFit("kimi", gateway)).toEqual({
      kind: "unsupported",
      reason: expect.stringContaining("config.toml"),
    });
  });

  it("leaves an agent nobody has checked as unchecked", () => {
    expect(inferenceAgentFit("grok", gateway)).toEqual({ kind: "unchecked" });
  });

  it("holds a CLI that needs a model until the endpoint names one", () => {
    const { model: _model, ...noModel } = gateway;
    expect(inferenceAgentFit("aider", noModel).kind).toBe("needs-model");
    expect(inferenceAgentFit("claude", noModel).kind).toBe("ready");
  });

  it("uses the first family in the CLI's own order that the endpoint serves", () => {
    const anthropicOnly = { ...gateway, baseUrls: { "anthropic-messages": "https://gw" } };
    const fit = inferenceAgentFit("opencode", anthropicOnly);
    expect(fit.kind === "ready" && fit.route.family).toBe("anthropic-messages");
    expect(findInferenceRoute("opencode", "openai-chat")?.kind).toBe("opencode-config");
  });
});

describe("projectInferenceRoute", () => {
  it("points Claude Code at the gateway and clears an inherited Anthropic key and headers", () => {
    expect(project("claude")).toEqual({
      env: {
        ANTHROPIC_BASE_URL: "https://gw.example.com",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_CUSTOM_HEADERS: "",
        ANTHROPIC_MODEL: "glm-5",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air",
      },
      args: [],
      keyEnv: "ANTHROPIC_AUTH_TOKEN",
    });
  });

  it("clears inherited header variables for Gemini CLI and Goose's OpenAI provider", () => {
    const geminiOnly = { ...gateway, baseUrls: { gemini: "https://gw" } };
    for (const inherited of [
      {},
      { GEMINI_CLI_CUSTOM_HEADERS: "a: b", OPENAI_CUSTOM_HEADERS: "a=b" },
    ]) {
      expect(project("gemini", geminiOnly, inherited)?.env.GEMINI_CLI_CUSTOM_HEADERS).toBe("");
      expect(project("goose", gateway, inherited)?.env.OPENAI_CUSTOM_HEADERS).toBe("");
    }
    // A route that clears a variable says nothing of it beside the CLI.
    const goose = inferenceAgentFit("goose", gateway);
    expect(goose.kind === "ready" && describeInferenceRoute(goose.route)).not.toContain(
      "OPENAI_CUSTOM_HEADERS"
    );
  });

  it("passes Codex a Responses provider whose key it reads from the environment", () => {
    const projection = project("codex");
    expect(projection?.env).toEqual({});
    expect(projection?.keyEnv).toBe(DAINTREE_INFERENCE_KEY_ENV);
    expect(projection?.args).toEqual([
      "-c",
      'model_providers.daintree-gw1.name="Gateway"',
      "-c",
      'model_providers.daintree-gw1.base_url="https://gw.example.com/v1"',
      "-c",
      `model_providers.daintree-gw1.env_key="${DAINTREE_INFERENCE_KEY_ENV}"`,
      "-c",
      'model_providers.daintree-gw1.wire_api="responses"',
      "-c",
      'model_provider="daintree-gw1"',
      "-c",
      'model="glm-5"',
    ]);
  });

  it("never puts a key into argv or env", () => {
    for (const agentId of BUILT_IN_AGENT_IDS) {
      const fit = inferenceAgentFit(agentId, gateway);
      if (fit.kind !== "ready") continue;
      const projection = projectInferenceRoute(fit.route, gateway);
      expect(projection?.env[projection.keyEnv], agentId).toBeUndefined();
    }
  });

  it("adds OpenCode's provider to an inline config the launch already carries", () => {
    const inherited = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        theme: "dark",
        provider: { mine: { npm: "x" } },
        mcp: { a: { type: "remote" } },
      }),
    };
    const projection = project("opencode", gateway, inherited);
    const config = JSON.parse(projection?.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.theme).toBe("dark");
    expect(config.mcp).toEqual({ a: { type: "remote" } });
    expect(config.provider.mine).toEqual({ npm: "x" });
    expect(config.provider["daintree-gw1"]).toEqual({
      npm: "@ai-sdk/openai-compatible",
      name: "Gateway",
      options: {
        baseURL: "https://gw.example.com/v1",
        apiKey: `{env:${DAINTREE_INFERENCE_KEY_ENV}}`,
      },
      models: { "glm-5": {} },
    });
    expect(config.model).toBe("daintree-gw1/glm-5");
  });

  it("reads an inline config in any case only on Windows, and refuses one it can't carry forward", () => {
    const lower = { opencode_config_content: JSON.stringify({ theme: "dark" }) };
    const themeOf = () =>
      JSON.parse(project("opencode", gateway, lower)?.env.OPENCODE_CONFIG_CONTENT ?? "{}").theme;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "linux" });
      expect(themeOf()).toBeUndefined();
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(themeOf()).toBe("dark");
      // Several spellings: the last wins, as the PTY's merge takes it.
      const spellings = {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "host" }),
        opencode_config_content: JSON.stringify({ theme: "global" }),
        Opencode_Config_Content: JSON.stringify({ theme: "project" }),
      };
      const themeIn = (env: Record<string, string>) =>
        JSON.parse(project("opencode", gateway, env)?.env.OPENCODE_CONFIG_CONTENT ?? "{}").theme;
      expect(themeIn(spellings)).toBe("project");
      expect(
        themeIn({
          Opencode_Config_Content: JSON.stringify({ theme: "global" }),
          opencode_config_content: JSON.stringify({ theme: "project" }),
        })
      ).toBe("project");
      // A later spelling with no value doesn't hide an earlier one that has one.
      expect(
        themeIn({
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "host" }),
          opencode_config_content: undefined as unknown as string,
        })
      ).toBe("host");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    // A comment, or anything but an object, would be dropped by a rewrite.
    for (const broken of ['{ "theme": "dark" // mine\n}', "[1]", "nope"]) {
      expect(() => project("opencode", gateway, { OPENCODE_CONFIG_CONTENT: broken })).toThrow(
        InferenceProjectionError
      );
    }
  });

  it("gives OpenCode's Anthropic package the /v1 base Claude Code leaves off", () => {
    const anthropicOnly = { ...gateway, baseUrls: { "anthropic-messages": "https://gw" } };
    const config = JSON.parse(
      project("opencode", anthropicOnly)?.env.OPENCODE_CONFIG_CONTENT ?? ""
    );
    expect(config.provider["daintree-gw1"].options.baseURL).toBe("https://gw/v1");
  });

  it("names Copilot's provider type and wire API for each family it speaks", () => {
    const anthropicOnly = { ...gateway, baseUrls: { "anthropic-messages": "https://gw" } };
    // Anthropic takes the key as a Bearer token, as Claude Code sends it.
    expect(project("copilot", anthropicOnly)).toEqual({
      env: {
        COPILOT_PROVIDER_TYPE: "anthropic",
        COPILOT_PROVIDER_BASE_URL: "https://gw",
        COPILOT_PROVIDER_API_KEY_COMMAND: "",
        COPILOT_PROVIDER_API_KEY: "",
        COPILOT_PROVIDER_HEADERS: "",
        COPILOT_MODEL: "glm-5",
      },
      args: [],
      keyEnv: "COPILOT_PROVIDER_BEARER_TOKEN",
    });
    const chatOnly = { ...gateway, baseUrls: { "openai-chat": "https://gw/v1" } };
    expect(project("copilot", chatOnly)?.env).toMatchObject({
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "completions",
      // Cleared: it would outrank the key the launch is given.
      COPILOT_PROVIDER_API_KEY_COMMAND: "",
    });
    const responsesOnly = { ...gateway, baseUrls: { "openai-responses": "https://gw/v1" } };
    expect(project("copilot", responsesOnly)?.env).toMatchObject({
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "responses",
    });
    // Every route clears the credentials that would replace its key, and
    // headers set up for another provider.
    for (const [endpoint, keyEnv, cleared] of [
      [chatOnly, "COPILOT_PROVIDER_API_KEY", "COPILOT_PROVIDER_BEARER_TOKEN"],
      [responsesOnly, "COPILOT_PROVIDER_API_KEY", "COPILOT_PROVIDER_BEARER_TOKEN"],
      [anthropicOnly, "COPILOT_PROVIDER_BEARER_TOKEN", "COPILOT_PROVIDER_API_KEY"],
    ] as const) {
      const projection = project("copilot", endpoint);
      expect(projection?.keyEnv).toBe(keyEnv);
      expect(projection?.env.COPILOT_PROVIDER_BASE_URL).toBe(Object.values(endpoint.baseUrls)[0]);
      expect(projection?.env).toMatchObject({
        COPILOT_PROVIDER_API_KEY_COMMAND: "",
        COPILOT_PROVIDER_HEADERS: "",
        COPILOT_MODEL: "glm-5",
        [cleared]: "",
      });
    }
  });

  it("splits Goose's URL into a host and a request path", () => {
    expect(project("goose")?.env).toMatchObject({
      GOOSE_PROVIDER: "openai",
      OPENAI_HOST: "https://gw.example.com",
      OPENAI_BASE_PATH: "v1/chat/completions",
      GOOSE_MODEL: "glm-5",
    });
    const bare = { ...gateway, baseUrls: { "openai-chat": "https://gw.example.com" } };
    expect(project("goose", bare)?.env.OPENAI_BASE_PATH).toBe("chat/completions");
    // Goose joins the path onto its host: one that reads as a URL of its own
    // stays a path there, and other CLIs keep the URL as given.
    for (const url of [
      "https://gw.example.com/https:/other.example/v1",
      "https://gw.example.com/team:blue/v1",
      "https://gw.example.com//other.example/v1",
    ]) {
      const joined = { ...gateway, baseUrls: { "openai-chat": normalizeInferenceBaseUrl(url)! } };
      const env = project("goose", joined)?.env ?? {};
      expect(env.OPENAI_HOST).toBe("https://gw.example.com");
      expect(new URL(env.OPENAI_BASE_PATH ?? "", `${env.OPENAI_HOST}/`).origin).toBe(
        "https://gw.example.com"
      );
      expect(new URL(env.OPENAI_BASE_PATH ?? "", `${env.OPENAI_HOST}/`).pathname).toBe(
        `${new URL(url).pathname}/chat/completions`
      );
    }
  });

  it("names Aider's model with its openai/ prefix", () => {
    // Aider's own variables, which it copies over OPENAI_API_BASE and
    // OPENAI_API_KEY, so an inherited AIDER_ one can't split the pair.
    // LiteLLM reads OPENAI_BASE_URL first, so an inherited one can't win.
    for (const stale of ["https://old.example", "https://gw.example.com/other"]) {
      expect(project("aider", gateway, { OPENAI_BASE_URL: stale })?.env).toEqual({
        AIDER_OPENAI_API_BASE: "https://gw.example.com/v1",
        OPENAI_BASE_URL: "https://gw.example.com/v1",
        AIDER_MODEL: "openai/glm-5",
      });
    }
    expect(project("aider")?.keyEnv).toBe("AIDER_OPENAI_API_KEY");
    expect(project("aider")?.args).toEqual([]);
  });

  it("gives Qwen Code its OpenAI-compatible base and model, or its own default model", () => {
    const chatOnly = { ...gateway, baseUrls: { "openai-chat": "https://gw/v1" } };
    expect(project("qwen", chatOnly, { OPENAI_MODEL: "theirs" })).toEqual({
      env: { OPENAI_BASE_URL: "https://gw/v1", OPENAI_MODEL: "glm-5" },
      args: [],
      keyEnv: "OPENAI_API_KEY",
    });
    expect(project("qwen", { ...chatOnly, model: undefined })?.env).toEqual({
      OPENAI_BASE_URL: "https://gw/v1",
    });
  });

  it("produces env a preset's own sanitizer would keep whole", () => {
    for (const agentId of BUILT_IN_AGENT_IDS) {
      const fit = inferenceAgentFit(agentId, gateway);
      if (fit.kind !== "ready") continue;
      const env = projectInferenceRoute(fit.route, gateway)?.env ?? {};
      const kept = sanitizeAgentEnv(env) ?? {};
      expect(kept, agentId).toEqual(env);
    }
  });
});

describe("endpoint field validation", () => {
  it("keeps an http(s) URL without its trailing slash", () => {
    expect(normalizeInferenceBaseUrl(" https://gw.example.com/v1/ ")).toBe(
      "https://gw.example.com/v1"
    );
    expect(normalizeInferenceBaseUrl("http://localhost:11434")).toBe("http://localhost:11434");
  });

  it("refuses URLs that carry credentials, a query, or another scheme", () => {
    expect(normalizeInferenceBaseUrl("https://user:pw@gw.example.com")).toBeNull();
    expect(normalizeInferenceBaseUrl("https://gw.example.com/v1?key=x")).toBeNull();
    expect(normalizeInferenceBaseUrl("https://gw.example.com/v1#x")).toBeNull();
    expect(normalizeInferenceBaseUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeInferenceBaseUrl("not a url")).toBeNull();
  });

  it("accepts gateway model ids and refuses ones a shell or config could read", () => {
    expect(normalizeInferenceModel("meta-llama/Llama-3.1-8B-Instruct")).toBe(
      "meta-llama/Llama-3.1-8B-Instruct"
    );
    expect(normalizeInferenceModel("  ")).toBeUndefined();
    expect(normalizeInferenceModel('glm"; rm -rf')).toBeNull();
    expect(normalizeInferenceModel("{env:HOME}")).toBeNull();
  });

  it("refuses names OpenCode would substitute into", () => {
    expect(normalizeInferenceName("My gateway")).toBe("My gateway");
    expect(normalizeInferenceName("{env:HOME}")).toBeNull();
    expect(normalizeInferenceName("<b>")).toBeNull();
    expect(normalizeInferenceName("   ")).toBeNull();
  });
});
