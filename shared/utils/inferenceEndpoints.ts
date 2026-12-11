import { getAgentConfig } from "../config/agentRegistry.js";
import {
  CLAUDE_MODEL_ALIASES,
  INFERENCE_API_FAMILIES,
  type AgentInferenceSupport,
  type ClaudeModelAlias,
  type InferenceApiFamily,
  type InferenceEndpointConfig,
  type InferenceEnvValue,
  type InferenceRoute,
} from "../config/inferenceEndpoints.js";

/**
 * What an inference endpoint (#18446) adds to one launch: env set over the
 * launch's own, and args appended to its command. Never the key: `keyEnv`
 * names the variable main fills from the keychain at spawn.
 */
export interface InferenceLaunchProjection {
  env: Record<string, string>;
  args: string[];
  keyEnv: string;
}

export const OPENCODE_CONFIG_ENV = "OPENCODE_CONFIG_CONTENT";

export const INFERENCE_NAME_MAX = 100;
const MODEL_ID = /^[A-Za-z0-9._:/@+-]{1,200}$/;

/** Built-in agents only: a plugin agent's declaration would be its own to trust. */
export function getAgentInferenceSupport(agentId: string): AgentInferenceSupport | undefined {
  return getAgentConfig(agentId)?.inferenceEndpoints;
}

export function findInferenceRoute(
  agentId: string,
  family: InferenceApiFamily
): InferenceRoute | undefined {
  const support = getAgentInferenceSupport(agentId);
  if (!support || !("routes" in support)) return undefined;
  return support.routes.find((route) => route.family === family);
}

/** The families an endpoint serves, in the order families are always listed. */
export function endpointFamilies(endpoint: Pick<InferenceEndpointConfig, "baseUrls">) {
  return INFERENCE_API_FAMILIES.filter((family) => !!endpoint.baseUrls[family]);
}

function routeNeedsModel(route: InferenceRoute): boolean {
  return route.kind !== "codex-config" && route.requiresModel === true;
}

/**
 * How one agent fits an endpoint, for the list the person picks from:
 * `ready` with the route a preset would use (the first family, in the CLI's
 * own preference, that the endpoint serves), `needs-model` when that route
 * can't start without a default model, `no-family` when the CLI speaks only
 * families the endpoint doesn't, `unsupported` with the CLI's reason, and
 * `unchecked` when nobody has confirmed either way.
 */
export type InferenceAgentFit =
  | { kind: "ready"; route: InferenceRoute }
  | { kind: "needs-model"; route: InferenceRoute }
  | { kind: "no-family"; families: InferenceApiFamily[] }
  | { kind: "unsupported"; reason: string }
  | { kind: "unchecked" };

export function inferenceAgentFit(
  agentId: string,
  endpoint: Pick<InferenceEndpointConfig, "baseUrls" | "model">
): InferenceAgentFit {
  const support = getAgentInferenceSupport(agentId);
  if (!support) return { kind: "unchecked" };
  if (!("routes" in support)) return { kind: "unsupported", reason: support.unsupported };
  const route = support.routes.find((candidate) => !!endpoint.baseUrls[candidate.family]);
  if (!route) return { kind: "no-family", families: support.routes.map((r) => r.family) };
  if (routeNeedsModel(route) && !endpoint.model) return { kind: "needs-model", route };
  return { kind: "ready", route };
}

/** The variables and flags a route sets, for showing beside the CLI. The key's variable is last. */
export function describeInferenceRoute(route: InferenceRoute): string[] {
  switch (route.kind) {
    case "env":
      return [
        ...Object.entries(route.env)
          .filter(([, value]) => value !== "")
          .map(([name]) => name),
        route.keyEnv,
      ];
    case "codex-config":
      return ["-c model_providers.…", "-c model_provider", route.keyEnv];
    case "opencode-config":
      return [OPENCODE_CONFIG_ENV, route.keyEnv];
  }
}

/** The id Codex's and OpenCode's provider blocks are filed under: never one of their built-ins. */
export function inferenceProviderId(endpointId: string): string {
  return `daintree-${endpointId}`;
}

/**
 * A base URL as an origin and a path relative to it, for a CLI that joins the
 * two. A path that would read as one of its own (a leading slash, or a first
 * segment with a colon, which reads as a scheme on another host) is anchored
 * with "./", as RFC 3986 says, so it resolves to the URL's path exactly.
 */
function urlParts(baseUrl: string): { origin: string; path: string } {
  const url = new URL(baseUrl);
  const relative = url.pathname.slice(1).replace(/\/+$/, "");
  const anchored = /^(\/|[^/]*:)/.test(relative) ? `./${relative}` : relative;
  return { origin: url.origin, path: anchored ? `${anchored}/` : "" };
}

function renderEnvValue(
  value: InferenceEnvValue,
  baseUrl: string,
  endpoint: InferenceEndpointConfig
): string | undefined {
  if (typeof value === "string") return value;
  if ("baseUrl" in value) {
    const suffix = value.suffix ?? "";
    if (value.baseUrl === "full") return baseUrl + suffix;
    const parts = urlParts(baseUrl);
    return value.baseUrl === "origin" ? parts.origin + suffix : parts.path + suffix;
  }
  if (value.model === "default") {
    return endpoint.model ? (value.prefix ?? "") + endpoint.model : undefined;
  }
  return endpoint.claudeModels?.[value.model] || undefined;
}

/** A TOML basic string. JSON's escapes are a subset TOML reads the same way. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function codexArgs(endpoint: InferenceEndpointConfig, baseUrl: string, keyEnv: string): string[] {
  const provider = inferenceProviderId(endpoint.id);
  const table = `model_providers.${provider}`;
  const overrides = [
    `${table}.name=${tomlString(endpoint.name)}`,
    `${table}.base_url=${tomlString(baseUrl)}`,
    `${table}.env_key=${tomlString(keyEnv)}`,
    `${table}.wire_api="responses"`,
    `model_provider=${tomlString(provider)}`,
  ];
  if (endpoint.model) overrides.push(`model=${tomlString(endpoint.model)}`);
  return overrides.flatMap((override) => ["-c", override]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * OpenCode's inline config with this endpoint's provider added and selected.
 * An inline config the launch already carries keeps everything else, its own
 * providers included; one that doesn't parse to an object was unusable to
 * OpenCode anyway, and is replaced. The key is read through OpenCode's own
 * `{env:…}` substitution, which inline config gets as config files do.
 */
export function mergeOpencodeProvider(
  inherited: string | undefined,
  endpoint: InferenceEndpointConfig,
  route: Extract<InferenceRoute, { kind: "opencode-config" }>,
  baseUrl: string
): string | undefined {
  if (!endpoint.model) return undefined;
  let base: Record<string, unknown> = {};
  if (inherited) {
    // As the MCP wiring does: an inline config that isn't plain JSON can't be
    // carried forward, so the launch stops rather than drop what it set.
    let parsed: unknown;
    try {
      parsed = JSON.parse(inherited);
    } catch {
      parsed = undefined;
    }
    if (!isPlainObject(parsed)) {
      throw new InferenceProjectionError(
        `the inherited ${OPENCODE_CONFIG_ENV} isn't a JSON object, so the endpoint's provider can't be added to it`
      );
    }
    base = parsed;
  }
  const provider = inferenceProviderId(endpoint.id);
  const providers = isPlainObject(base.provider) ? base.provider : {};
  return JSON.stringify({
    ...base,
    provider: {
      ...providers,
      [provider]: {
        npm: route.npm,
        name: endpoint.name,
        options: {
          baseURL: baseUrl + (route.baseUrlSuffix ?? ""),
          apiKey: `{env:${route.keyEnv}}`,
        },
        models: { [endpoint.model]: {} },
      },
    },
    model: `${provider}/${endpoint.model}`,
  });
}

/** Thrown when a launch's own env leaves no safe way to apply the endpoint. */
export class InferenceProjectionError extends Error {}

/**
 * `name` in a launch's env: exactly, and on Windows, where env names are
 * case-insensitive, the last spelling in any case, as the PTY's merge takes it.
 */
function inheritedValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined {
  if (typeof process === "undefined" || process.platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) found = value;
  }
  return found;
}

/**
 * Whether the user's own preset `presetId` for `agentId` carries an endpoint
 * link, read straight from stored agent settings. A cheap gate for a spawn:
 * the service reads the link properly, and refuses one it can't serve.
 */
export function hasInferenceEndpointLink(
  agentSettings: unknown,
  agentId: string,
  presetId: string
): boolean {
  const agents = isPlainObject(agentSettings) ? agentSettings.agents : undefined;
  const entry = isPlainObject(agents) ? agents[agentId] : undefined;
  const presets = isPlainObject(entry) ? entry.customPresets : undefined;
  if (!Array.isArray(presets)) return false;
  return presets.some(
    (preset) =>
      isPlainObject(preset) && preset.id === presetId && preset.inferenceEndpoint !== undefined
  );
}

/**
 * What a launch on `route` gets from `endpoint`, or null when the endpoint
 * can't serve it (no URL for the route's family, or no model for a route
 * that needs one). `inheritedEnv` is the launch's env before this, read only
 * for an inline config OpenCode would otherwise lose.
 */
export function projectInferenceRoute(
  route: InferenceRoute,
  endpoint: InferenceEndpointConfig,
  inheritedEnv: Readonly<Record<string, string | undefined>> = {}
): InferenceLaunchProjection | null {
  const baseUrl = endpoint.baseUrls[route.family];
  if (!baseUrl) return null;
  if (routeNeedsModel(route) && !endpoint.model) return null;
  switch (route.kind) {
    case "env": {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(route.env)) {
        const rendered = renderEnvValue(value, baseUrl, endpoint);
        if (rendered !== undefined) env[name] = rendered;
      }
      return { env, args: [], keyEnv: route.keyEnv };
    }
    case "codex-config":
      return { env: {}, args: codexArgs(endpoint, baseUrl, route.keyEnv), keyEnv: route.keyEnv };
    case "opencode-config": {
      const content = mergeOpencodeProvider(
        inheritedValue(inheritedEnv, OPENCODE_CONFIG_ENV),
        endpoint,
        route,
        baseUrl
      );
      if (content === undefined) return null;
      return { env: { [OPENCODE_CONFIG_ENV]: content }, args: [], keyEnv: route.keyEnv };
    }
  }
}

/** A base URL an endpoint may store: http(s), no credentials, no query or fragment, no trailing slash. */
export function normalizeInferenceBaseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function normalizeInferenceModel(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return MODEL_ID.test(trimmed) ? trimmed : null;
}

/**
 * A display name an endpoint and its presets may carry. Braces are refused
 * too: the name lands in OpenCode's inline config, where `{env:…}` and
 * `{file:…}` are substituted.
 */
export function normalizeInferenceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > INFERENCE_NAME_MAX) return null;
  // eslint-disable-next-line no-control-regex
  if (/[<>{}\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeClaudeModels(
  value: unknown
): Partial<Record<ClaudeModelAlias, string>> | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const out: Partial<Record<ClaudeModelAlias, string>> = {};
  for (const alias of CLAUDE_MODEL_ALIASES) {
    const model = normalizeInferenceModel((value as Record<string, unknown>)[alias]);
    if (model === null) return null;
    if (model) out[alias] = model;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
