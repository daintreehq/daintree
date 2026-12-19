/**
 * Inference endpoints (#18446): one gateway the user adds once, with a preset
 * in every installed CLI that can reach it at launch. Each agent declares how
 * (`AgentConfig.inferenceEndpoints`), taken from that CLI's own documentation,
 * and a launch applies the endpoint through env and args alone: nothing is
 * ever written into the CLI's own config.
 */

/**
 * The wire protocols a gateway can speak. The two OpenAI ones are separate
 * because a CLI speaks one of them: Codex takes only Responses (`wire_api =
 * "chat"` is refused outright), so a Chat-only gateway can't back it.
 */
export const INFERENCE_API_FAMILIES = [
  "anthropic-messages",
  "openai-chat",
  "openai-responses",
  "gemini",
] as const;

export type InferenceApiFamily = (typeof INFERENCE_API_FAMILIES)[number];

export const INFERENCE_API_FAMILY_LABELS: Readonly<Record<InferenceApiFamily, string>> = {
  "anthropic-messages": "Anthropic Messages",
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  gemini: "Google Gemini",
};

/** What each family's base URL is expected to look like, as its clients append to it. */
export const INFERENCE_API_FAMILY_URL_HINTS: Readonly<Record<InferenceApiFamily, string>> = {
  "anthropic-messages": "Without /v1: clients append /v1/messages",
  "openai-chat": "Usually ends in /v1: clients append /chat/completions",
  "openai-responses": "Usually ends in /v1: clients append /responses",
  gemini: "Clients append /v1beta/models/…",
};

export function isInferenceApiFamily(value: unknown): value is InferenceApiFamily {
  return typeof value === "string" && (INFERENCE_API_FAMILIES as readonly string[]).includes(value);
}

export const CLAUDE_MODEL_ALIASES = ["opus", "sonnet", "haiku"] as const;
export type ClaudeModelAlias = (typeof CLAUDE_MODEL_ALIASES)[number];

/**
 * One environment value a route sets. A string is a literal (an empty one
 * clears an inherited variable). `baseUrl` reads the family's URL: whole, its
 * origin, or its path (no leading slash, a trailing one when non-empty) before
 * `suffix`. `model` reads the endpoint's default model or one of Claude Code's
 * alias models; a variable whose model is unset is left out.
 */
export type InferenceEnvValue =
  | string
  | { baseUrl: "full" | "origin" | "path"; suffix?: string }
  | { model: "default"; prefix?: string }
  | { model: ClaudeModelAlias };

/**
 * How a CLI reaches a gateway of one family, all at launch:
 *
 * - `env`: variables the CLI reads, the key in `keyEnv`.
 * - `codex-config`: a `model_providers.<id>` table and `model_provider` passed
 *   as Codex's own `-c` overrides, the key read from the pane's environment
 *   through `env_key`, never from argv.
 * - `opencode-config`: a `provider.<id>` block in `OPENCODE_CONFIG_CONTENT`,
 *   merged into any inline config the launch already carries, its key read
 *   from the pane's environment through an `{env:…}` reference. `npm` is
 *   the AI SDK package that speaks the family; `baseUrlSuffix` is what that
 *   package expects after the family's usual base.
 *
 * An `env` value of "" clears a variable an inherited value of would send to
 * the endpoint beside its key: another provider's credential, key command or
 * extra headers.
 *
 * `requiresModel` keeps a CLI unselectable until the endpoint names a model,
 * for a CLI that would otherwise ask the gateway for a model of its own
 * vendor's. `note` is shown beside the CLI, for a condition Daintree can't
 * satisfy for the user.
 */
export type InferenceRoute =
  | {
      kind: "env";
      family: InferenceApiFamily;
      env: Readonly<Record<string, InferenceEnvValue>>;
      keyEnv: string;
      requiresModel?: true;
      note?: string;
    }
  | { kind: "codex-config"; family: "openai-responses"; keyEnv: string }
  | {
      kind: "opencode-config";
      family: InferenceApiFamily;
      npm: string;
      baseUrlSuffix?: string;
      keyEnv: string;
      requiresModel: true;
    };

/**
 * An agent's answer to "can it use an inference endpoint". `routes` is in the
 * CLI's order of preference: a preset uses the first family the endpoint
 * serves. `unsupported` says why not, in words for the person choosing. An
 * agent with neither has not been checked, which is not the same as "can't".
 */
export type AgentInferenceSupport =
  | { routes: readonly [InferenceRoute, ...InferenceRoute[]] }
  | { unsupported: string };

/**
 * The variable Codex's and OpenCode's provider blocks read the key from. Owned
 * by Daintree, so it can't collide with a key the user exports for the CLI's
 * own vendor.
 */
export const DAINTREE_INFERENCE_KEY_ENV = "DAINTREE_INFERENCE_API_KEY";

/** An endpoint as everything outside main's store sees it: never its key. */
export interface InferenceEndpointConfig {
  id: string;
  name: string;
  /** Brand colour for the presets it creates (CSS hex). */
  color?: string;
  /** One base URL per family the gateway speaks; the keys are its declared families. */
  baseUrls: Partial<Record<InferenceApiFamily, string>>;
  /** The model every linked CLI starts on, unless a launch picks another. */
  model?: string;
  /** Claude Code's `opus` / `sonnet` / `haiku` aliases, resolved to the gateway's ids. */
  claudeModels?: Partial<Record<ClaudeModelAlias, string>>;
}

/** A preset's link to the endpoint it launches through, and the family it uses. */
export interface InferenceEndpointLink {
  endpointId: string;
  family: InferenceApiFamily;
}

const ENDPOINT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isInferenceEndpointId(value: unknown): value is string {
  return typeof value === "string" && ENDPOINT_ID.test(value);
}

export function isInferenceEndpointLink(value: unknown): value is InferenceEndpointLink {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { endpointId, family } = value as Record<string, unknown>;
  return isInferenceEndpointId(endpointId) && isInferenceApiFamily(family);
}
