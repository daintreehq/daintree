import type {
  ClaudeModelAlias,
  InferenceApiFamily,
  InferenceEndpointConfig,
} from "../../config/inferenceEndpoints.js";

/** What main stores for an endpoint (#18446): its public fields and its key's ciphertext. */
export interface StoredInferenceEndpoint extends InferenceEndpointConfig {
  /** Base64 ciphertext from the OS keychain's async `safeStorage` API. */
  keyCipher: string;
  /** Bumped by every change, so an edit made from a stale view is refused. */
  revision: number;
}

/** A custom preset linked to an endpoint, as the endpoint's list names it. */
export interface InferenceEndpointLinkedPreset {
  agentId: string;
  presetId: string;
  presetName: string;
  family: InferenceApiFamily;
}

export interface InferenceEndpointView extends InferenceEndpointConfig {
  revision: number;
  presets: InferenceEndpointLinkedPreset[];
}

/**
 * Every endpoint on this host, and the tier a new key would be sealed with:
 * a key is refused rather than stored in plaintext when it isn't `keychain`.
 */
export interface InferenceEndpointsSnapshot {
  endpoints: InferenceEndpointView[];
  keyStorage: "keychain" | "locked" | "unavailable";
}

/** The fields a person edits; the id is main's to mint. */
export interface InferenceEndpointFields {
  name: string;
  color?: string;
  baseUrls: Partial<Record<InferenceApiFamily, string>>;
  model?: string;
  claudeModels?: Partial<Record<ClaudeModelAlias, string>>;
}

export interface CreateInferenceEndpointPayload {
  fields: InferenceEndpointFields;
  key: string;
  /** The agents to make a linked preset for, each on the first family it and the endpoint share. */
  agentIds: string[];
}

export interface UpdateInferenceEndpointPayload {
  id: string;
  /** The revision the edit was made from; a newer one refuses it. */
  revision: number;
  fields: InferenceEndpointFields;
  /** A replacement key; omitted keeps the sealed one. */
  key?: string;
  /** Agents to make a linked preset for now, beside the ones already linked. */
  addAgentIds?: string[];
}

export interface RemoveInferenceEndpointPayload {
  id: string;
  /** The revision the confirm listed; a newer one refuses the removal. */
  revision: number;
  /**
   * `remove` deletes its linked presets. `keep` unlinks them, leaving
   * ordinary presets that launch on each CLI's own provider and sign-in.
   */
  presets: "remove" | "keep";
}
